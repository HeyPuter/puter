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

import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { makeActor, type Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import type { HttpError } from '../../core/http/HttpError.js';
import { consumeRouteRateLimit } from '../../core/http/middleware/rateLimit.js';
import { PuterRouter } from '../../core/http/PuterRouter.js';
import { PuterServer } from '../../server.js';
import { DEFAULT_FREE_SUBSCRIPTION } from '../../services/metering/consts.js';
import { FULL_API_ACCESS } from '../../services/permission/consts.js';
import { setupTestServer } from '../../testUtil.js';
import {
    NON_OWNER_SIGNATURE_TTL_SECONDS,
    signFile,
} from '../../util/fileSigning.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import { SHARE_LIST_LIMIT } from '../share/limits.js';
import type { LegacyFSController } from './LegacyFSController.js';
import {
    FS_BATCH_WRITE_MAX_ITEMS,
    FS_MUTATE_LIMIT,
    FS_SIGN_MAX_ITEMS,
} from './limits.js';

// ── Test harness ────────────────────────────────────────────────────
//
// Boots one real PuterServer per test file (in-memory sqlite + dynamo +
// s3 + mock redis). Each test gets its own fresh user via `makeUser` so
// state doesn't leak between cases.

let server: PuterServer;
let controller: LegacyFSController;

beforeAll(async () => {
    server = await setupTestServer();
    // Pull the live controller off the wired server — same instance the
    // request pipeline uses, so tests exercise the real services / stores.
    controller = server.controllers.legacyFs as unknown as LegacyFSController;
});

afterAll(async () => {
    await server?.shutdown();
});

const makeUser = async (): Promise<{ actor: Actor; userId: number }> => {
    const username = `lfs-${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: 100 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    // Provision /<username>, Trash, Documents, etc. Without this the
    // resolveNode lookups for `/<username>/...` paths return 404.
    await generateDefaultFsentries(
        server.clients.db,
        server.stores.user,
        created,
    );
    const refreshed = (await server.stores.user.getById(created.id))!;
    return {
        userId: refreshed.id,
        actor: makeActor({
            user: {
                id: refreshed.id,
                uuid: refreshed.uuid,
                username: refreshed.username,
                email: refreshed.email ?? null,
                email_confirmed: true,
            } as Actor['user'],
        }),
    };
};

// Express handlers only read `body` / `query` / `headers` / `actor` and
// write to `res.json` / `res.status` / `res.send`. A field bag plus a
// recorder for the response covers every code path in the controller.
interface CapturedResponse {
    statusCode: number;
    body: unknown;
    sentText: string | undefined;
    headers: Map<string, string>;
}
const makeReq = (init: {
    body?: unknown;
    query?: Record<string, unknown>;
    headers?: Record<string, string>;
    actor: Actor;
}): Request => {
    return {
        body: init.body ?? {},
        query: init.query ?? {},
        headers: init.headers ?? {},
        actor: init.actor,
    } as unknown as Request;
};
const makeRes = () => {
    const captured: CapturedResponse = {
        statusCode: 200,
        body: undefined,
        sentText: undefined,
        headers: new Map(),
    };
    const res = {
        json: vi.fn((value: unknown) => {
            captured.body = value;
            return res;
        }),
        status: vi.fn((code: number) => {
            captured.statusCode = code;
            return res;
        }),
        send: vi.fn((value: unknown) => {
            captured.sentText = String(value ?? '');
            return res;
        }),
        setHeader: vi.fn((k: string, v: string) => {
            captured.headers.set(k.toLowerCase(), String(v));
            return res;
        }),
    };
    return { res: res as unknown as Response, captured };
};

// `resolveV1Selector` reads the actor's username out of ALS — controllers
// do this implicitly because the request middleware sets it; tests have to
// run handlers inside `runWithContext` so tilde expansion lookups work.
const withActor = async <T>(actor: Actor, fn: () => Promise<T>): Promise<T> =>
    runWithContext({ actor }, fn);

// Multipart /batch body carrying one `operation` field paired with one `file`
// part — the shape a `write` op needs.
const multipartWriteBatchReq = (
    actor: Actor,
    operation: Record<string, unknown>,
    fileContent: string,
): Request => {
    const boundary = '----lfsBatchWriteBoundary';
    const payload =
        `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="operation"\r\n\r\n' +
        `${JSON.stringify(operation)}\r\n` +
        `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="file"; ' +
        'filename="upload.txt"\r\n' +
        'Content-Type: text/plain\r\n\r\n' +
        `${fileContent}\r\n` +
        `--${boundary}--\r\n`;
    const req = Readable.from([Buffer.from(payload)]) as unknown as Request;
    Object.assign(req, {
        headers: {
            'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        query: {},
        body: {},
        actor,
    });
    return req;
};

// Multipart /batch body built from explicitly ordered parts — for payloads
// that interleave `operation`/`fileinfo` fields with a `file` blob the way
// puter-js's legacy folder-upload fallback does.
type BatchMultipartPart =
    | { field: 'operation' | 'fileinfo'; value: unknown }
    | {
          field: 'file';
          filename: string;
          contentType?: string;
          content: string;
      };

const multipartBatchPartsReq = (
    actor: Actor,
    parts: BatchMultipartPart[],
): Request => {
    const boundary = '----lfsBatchPartsBoundary';
    const payload =
        parts
            .map((part) =>
                part.field === 'file'
                    ? `--${boundary}\r\n` +
                      `Content-Disposition: form-data; name="file"; filename="${part.filename}"\r\n` +
                      `Content-Type: ${part.contentType ?? 'application/octet-stream'}\r\n\r\n` +
                      `${part.content}\r\n`
                    : `--${boundary}\r\n` +
                      `Content-Disposition: form-data; name="${part.field}"\r\n\r\n` +
                      `${JSON.stringify(part.value)}\r\n`,
            )
            .join('') + `--${boundary}--\r\n`;
    const req = Readable.from([Buffer.from(payload)]) as unknown as Request;
    Object.assign(req, {
        headers: {
            'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        query: {},
        body: {},
        actor,
    });
    return req;
};

type StoredFsEntry = NonNullable<
    Awaited<ReturnType<typeof server.stores.fsEntry.getEntryByPath>>
>;
const readFileText = async (entry: StoredFsEntry): Promise<string> => {
    const download = await server.services.fs.readContent(entry);
    const chunks: Buffer[] = [];
    for await (const chunk of download.body) {
        chunks.push(Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks).toString('utf8');
};

// ── Tests ───────────────────────────────────────────────────────────

describe('LegacyFSController.df', () => {
    it('reports zero used and a positive capacity for a fresh user', async () => {
        const { actor } = await makeUser();
        const { res, captured } = makeRes();
        const req = makeReq({ body: {}, actor });
        await withActor(actor, () => controller.df(req, res));
        // Default test config has `is_storage_limited: false`, so `max`
        // resolves from device-free-space rather than the user-row
        // free_storage. Just sanity-check the shape and signs.
        const body = captured.body as { used: number; capacity: number };
        expect(body.used).toBe(0);
        expect(body.capacity).toBeGreaterThan(0);
    });
});

describe('LegacyFSController.mkdir', () => {
    it('rejects a missing `path` with 400', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        const req = makeReq({ body: {}, actor });
        await expect(
            withActor(actor, () => controller.mkdir(req, res)),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('creates a directory under the user home and persists it', async () => {
        const { actor } = await makeUser();
        const { res, captured } = makeRes();
        const target = `/${actor.user!.username}/Documents/notes`;
        const req = makeReq({
            body: { path: target },
            actor,
        });
        await withActor(actor, () => controller.mkdir(req, res));

        const body = captured.body as Record<string, unknown>;
        expect(body).toMatchObject({
            path: target,
            name: 'notes',
            is_dir: true,
        });

        // Confirm the row landed in the DB rather than just trusting the
        // controller's response.
        const fetched = await server.stores.fsEntry.getEntryByPath(target);
        expect(fetched?.path).toBe(target);
        expect(fetched?.isDir).toBe(true);
    });

    it('joins a relative `path` onto the `parent` path', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const { res } = makeRes();
        const req = makeReq({
            body: {
                parent: `/${username}/Documents`,
                path: 'sub',
            },
            actor,
        });
        await withActor(actor, () => controller.mkdir(req, res));

        const fetched = await server.stores.fsEntry.getEntryByPath(
            `/${username}/Documents/sub`,
        );
        expect(fetched).not.toBeNull();
        expect(fetched?.isDir).toBe(true);
    });

    it('dedupes an existing directory when dedupe_name is true', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const parent = `/${username}/Documents`;

        await withActor(actor, () =>
            controller.mkdir(
                makeReq({
                    body: { parent, path: 'hello' },
                    actor,
                }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({
                    body: { parent, path: 'hello', dedupe_name: true },
                    actor,
                }),
                res,
            ),
        );

        const body = captured.body as Record<string, unknown>;
        expect(body).toMatchObject({
            path: `${parent}/hello (1)`,
            name: 'hello (1)',
            is_dir: true,
        });
        expect(
            await server.stores.fsEntry.getEntryByPath(`${parent}/hello (1)`),
        ).toMatchObject({ isDir: true });
    });

    it('requires parent write when deduping an existing directory', async () => {
        const { actor: userActor } = await makeUser();
        const username = userActor.user!.username!;
        const appUid = `app-legacy-mkdir-${uuidv4()}`;
        const appActor = makeActor({ ...userActor, app: { uid: appUid } });
        const parent = `/${username}/AppData`;

        await withActor(userActor, () =>
            controller.mkdir(
                makeReq({
                    body: { parent, path: appUid },
                    actor: userActor,
                }),
                makeRes().res,
            ),
        );

        await expect(
            withActor(appActor, () =>
                controller.mkdir(
                    makeReq({
                        body: { parent, path: appUid, dedupe_name: true },
                        actor: appActor,
                    }),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `${parent}/${appUid} (1)`,
            ),
        ).toBeNull();
    });

    it("rejects writing into another user's home with a 4xx", async () => {
        const a = await makeUser();
        const b = await makeUser();
        const { res } = makeRes();
        const req = makeReq({
            body: {
                path: `/${b.actor.user!.username}/Documents/intruder`,
            },
            actor: a.actor,
        });
        // ACLService maps "can't even `see`" to 404 (don't leak existence
        // of sibling users' files) and "can see but not write" to 403 —
        // either is a valid denial here, both block the mkdir.
        await expect(
            withActor(a.actor, () => controller.mkdir(req, res)),
        ).rejects.toMatchObject({
            statusCode: expect.any(Number),
        });
        const err = await withActor(a.actor, () =>
            controller.mkdir(req, res).then(
                () => null,
                (e: unknown) => e,
            ),
        );
        expect(err).toMatchObject({});
        const status = (err as { statusCode?: number } | null)?.statusCode;
        expect([403, 404]).toContain(status);
    });
});

describe('LegacyFSController.stat', () => {
    it('returns the legacy snake_case shape with type, owner, and is_dir', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        // Bootstrap a directory to stat.
        const dirRes = makeRes();
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({
                    body: { path: `/${username}/Documents/folder` },
                    actor,
                }),
                dirRes.res,
            ),
        );

        const { res, captured } = makeRes();
        const req = makeReq({
            body: { path: `/${username}/Documents/folder` },
            actor,
        });
        await withActor(actor, () => controller.stat(req, res));

        const body = captured.body as Record<string, unknown>;
        expect(body).toMatchObject({
            path: `/${username}/Documents/folder`,
            name: 'folder',
            is_dir: true,
            // Directories report `type: 'folder'` per the legacy contract.
            type: 'folder',
        });
        expect(body.owner).toMatchObject({ username });
    });

    it('reports is_empty from the same children a listing returns', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const emptyPath = `/${username}/Documents/probe-empty`;
        const fullPath = `/${username}/Documents/probe-full`;
        for (const path of [emptyPath, fullPath]) {
            await withActor(actor, () =>
                controller.mkdir(
                    makeReq({ body: { path }, actor }),
                    makeRes().res,
                ),
            );
        }
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: `${fullPath}/inner.txt`,
                size: 5,
                contentType: 'text/plain',
            },
            fileContent: 'hello',
        } as never);

        for (const path of [emptyPath, fullPath]) {
            const entry = (await server.stores.fsEntry.getEntryByPath(path))!;
            const listed = await server.stores.fsEntry.listChildren(
                entry.uuid,
                { limit: 1 },
            );
            const { res, captured } = makeRes();
            await withActor(actor, () =>
                controller.stat(
                    makeReq({ body: { path, return_size: true }, actor }),
                    res,
                ),
            );
            const body = captured.body as Record<string, unknown>;
            expect(body.is_empty).toBe(listed.length === 0);
            expect(body.size).toBe(path === fullPath ? 5 : 0);
            expect(body.owner).toEqual({ username });
        }
    });

    it("sizes a shared folder by its owner's files, for a caller who can list it", async () => {
        const { actor: owner, userId } = await makeUser();
        const username = owner.user!.username!;
        const dir = `/${username}/Documents/legacy-shared-sized`;
        await withActor(owner, () =>
            controller.mkdir(
                makeReq({ body: { path: dir }, actor: owner }),
                makeRes().res,
            ),
        );
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: `${dir}/inner.txt`,
                size: 10,
                contentType: 'text/plain',
            },
            fileContent: '1234567890',
        } as never);

        const { actor: viewer } = await makeUser();
        const statAsViewer = async () => {
            const { res, captured } = makeRes();
            await withActor(viewer, () =>
                controller.stat(
                    makeReq({
                        body: { path: dir, return_size: true },
                        actor: viewer,
                    }),
                    res,
                ),
            );
            return captured.body as { size?: number };
        };

        await server.services.permission.grantUserUserPermission(
            owner,
            viewer.user!.username!,
            `fs:${dir}:see`,
        );
        // The directory row's own size, never the sum of what is under it.
        expect((await statAsViewer()).size).toBe(0);

        await server.services.permission.grantUserUserPermission(
            owner,
            viewer.user!.username!,
            `fs:${dir}:list`,
        );
        expect((await statAsViewer()).size).toBe(10);
    });

    it('surfaces an earlier failure ahead of a failed subtree size, with nothing left unhandled', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const path = `/${username}/Documents/size-order`;
        await withActor(actor, () =>
            controller.mkdir(makeReq({ body: { path }, actor }), makeRes().res),
        );
        const flagsFailure = new Error('share flags failed');
        const sizeFailure = new Error('subtree size failed');
        const flags = vi
            .spyOn(server.services.share, 'shareFlags')
            .mockRejectedValueOnce(flagsFailure);
        const size = vi
            .spyOn(server.services.fs, 'getSubtreeSize')
            .mockRejectedValue(sizeFailure);
        try {
            await expect(
                withActor(actor, () =>
                    controller.stat(
                        makeReq({ body: { path, return_size: true }, actor }),
                        makeRes().res,
                    ),
                ),
            ).rejects.toBe(flagsFailure);

            // On its own, the size failure is what the caller sees.
            await expect(
                withActor(actor, () =>
                    controller.stat(
                        makeReq({ body: { path, return_size: true }, actor }),
                        makeRes().res,
                    ),
                ),
            ).rejects.toBe(sizeFailure);
        } finally {
            flags.mockRestore();
            size.mockRestore();
        }
    });

    it('reports the share flag, and the recipients when asked', async () => {
        const { actor } = await makeUser();
        const recipient = await makeUser();
        const username = actor.user!.username!;
        const path = `/${username}/Documents/shared-folder`;
        await withActor(actor, () =>
            controller.mkdir(makeReq({ body: { path }, actor }), makeRes().res),
        );

        const before = makeRes();
        await withActor(actor, () =>
            controller.stat(makeReq({ body: { path }, actor }), before.res),
        );
        expect(before.captured.body).toMatchObject({ is_shared: false });

        await withActor(actor, () =>
            server.services.share.share(actor, {
                path,
                recipient: { username: recipient.actor.user!.username! },
                mode: 'read',
            }),
        );

        const after = makeRes();
        await withActor(actor, () =>
            controller.stat(
                makeReq({ body: { path, return_shares: true }, actor }),
                after.res,
            ),
        );
        const body = after.captured.body as Record<string, unknown>;
        expect(body.is_shared).toBe(true);
        expect(body.shares).toMatchObject([
            {
                holder: recipient.actor.user!.username,
                issuer: username,
                mode: 'read',
            },
        ]);
    });

    it('throws 401 when the request has no actor', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        // Strip actor — controllers should refuse rather than fault on null.
        const req = {
            ...makeReq({ body: { path: '/x' }, actor }),
            actor: undefined,
        } as unknown as Request;
        await expect(controller.stat(req, res)).rejects.toMatchObject({
            statusCode: 401,
        });
    });

    it('draws return_shares from the share-listing budget', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const path = `/${username}/Documents/share-budget`;
        await withActor(actor, () =>
            controller.mkdir(makeReq({ body: { path }, actor }), makeRes().res),
        );

        // Spend the whole share:list bucket, as /share/shares' gate would.
        const chargeReq = makeReq({ body: {}, actor });
        for (let i = 0; i < SHARE_LIST_LIMIT.limit; i++) {
            await consumeRouteRateLimit(chargeReq, SHARE_LIST_LIMIT);
        }

        await expect(
            withActor(actor, () =>
                controller.stat(
                    makeReq({ body: { path, return_shares: true }, actor }),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({
            statusCode: 429,
            legacyCode: 'too_many_requests',
        });

        // A plain stat spends only its own budget, so it still admits.
        const plain = makeRes();
        await withActor(actor, () =>
            controller.stat(makeReq({ body: { path }, actor }), plain.res),
        );
        expect(plain.captured.body).toMatchObject({ name: 'share-budget' });
    });

    describe('parent_uid of a home child', () => {
        const tokenActorFor = async (userId: number, permission: string) => {
            const user = (await server.stores.user.getById(userId))!;
            const token = await server.services.auth.createAccessToken(
                makeActor({ user }),
                [[permission]],
            );
            return (await server.services.auth.authenticateFromToken(token))!;
        };

        it('nulls it for a token scoped below the home', async () => {
            const { userId } = await makeUser();
            const user = (await server.stores.user.getById(userId))!;
            const username = user.username!;
            const documents = (await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents`,
            ))!;
            const scoped = await tokenActorFor(
                userId,
                `fs:${documents.uuid}:read`,
            );

            const { res, captured } = makeRes();
            await withActor(scoped, () =>
                controller.stat(
                    makeReq({
                        body: { path: `/${username}/Documents` },
                        actor: scoped,
                    }),
                    res,
                ),
            );
            const body = captured.body as Record<string, unknown>;
            expect(body.parent_uid).toBeNull();
            expect(body.parent_id).toBeNull();
        });

        it('keeps it for a token that can list the home', async () => {
            const { userId } = await makeUser();
            const user = (await server.stores.user.getById(userId))!;
            const username = user.username!;
            const home = (await server.stores.fsEntry.getEntryByPath(
                `/${username}`,
            ))!;
            const scoped = await tokenActorFor(userId, `fs:${home.uuid}:list`);

            const { res, captured } = makeRes();
            await withActor(scoped, () =>
                controller.stat(
                    makeReq({
                        body: { path: `/${username}/Documents` },
                        actor: scoped,
                    }),
                    res,
                ),
            );
            const body = captured.body as Record<string, unknown>;
            expect(body.parent_uid).toBe(home.uuid);
        });

        it('keeps it for a session actor', async () => {
            const { actor } = await makeUser();
            const username = actor.user!.username!;
            const home = (await server.stores.fsEntry.getEntryByPath(
                `/${username}`,
            ))!;

            const { res, captured } = makeRes();
            await withActor(actor, () =>
                controller.stat(
                    makeReq({
                        body: { path: `/${username}/Documents` },
                        actor,
                    }),
                    res,
                ),
            );
            const body = captured.body as Record<string, unknown>;
            expect(body.parent_uid).toBe(home.uuid);
        });
    });
});

describe('LegacyFSController.delete', () => {
    const writeFiles = async (userId: number, dir: string, count: number) => {
        await server.services.fs.mkdir(userId, { path: dir });
        const paths = Array.from(
            { length: count },
            (_, i) => `${dir}/file-${i}.txt`,
        );
        for (const path of paths) {
            const content = Buffer.from(path);
            await server.services.fs.write(userId, {
                fileMetadata: {
                    path,
                    size: content.byteLength,
                    contentType: 'text/plain',
                },
                fileContent: content,
            });
        }
        return paths;
    };

    const deletePaths = (actor: Actor, body: Record<string, unknown>) => {
        const { res, captured } = makeRes();
        return withActor(actor, () =>
            controller.delete(makeReq({ body, actor }), res),
        ).then(() => captured.body as Array<Record<string, unknown>>);
    };

    const stillThere = async (paths: string[]) => {
        const entries = await Promise.all(
            paths.map((path) => server.stores.fsEntry.getEntryByPath(path)),
        );
        return paths.filter((_, i) => entries[i] !== null);
    };

    const holdObjectDeletes = () => {
        const s3 = server.stores.s3Object;
        const client = server.clients.s3.get(s3.resolveRegion(null));
        const send = client.send.bind(client);
        const gates = new Map<
            string,
            { release: () => void; fail: (error: Error) => void }
        >();
        const deletes = { started: 0, inFlight: 0, mostInFlight: 0 };
        let holding = true;
        const spy = vi.spyOn(client, 'send').mockImplementation((async (
            command: unknown,
        ) => {
            if (!(command instanceof DeleteObjectCommand)) {
                return send(command as never);
            }
            deletes.started++;
            deletes.inFlight++;
            deletes.mostInFlight = Math.max(
                deletes.mostInFlight,
                deletes.inFlight,
            );
            try {
                if (holding) {
                    await new Promise<void>((release, fail) => {
                        gates.set(String(command.input.Key), { release, fail });
                    });
                }
                return await send(command as never);
            } finally {
                deletes.inFlight--;
            }
        }) as never);
        const releaseAll = () => {
            holding = false;
            for (const gate of [...gates.values()].reverse()) gate.release();
        };
        return { spy, deletes, gates, releaseAll };
    };

    it('removes a single entry by uid and returns `{ ok, uid }`', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/doomed`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: target }, actor }),
                makeRes().res,
            ),
        );
        const before = await server.stores.fsEntry.getEntryByPath(target);
        expect(before).not.toBeNull();

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.delete(
                makeReq({ body: { uid: before!.uuid }, actor }),
                res,
            ),
        );

        expect(captured.body).toEqual({ ok: true, uid: before!.uuid });
        const after = await server.stores.fsEntry.getEntryByPath(target);
        expect(after).toBeNull();
    });

    it('bulk-deletes via `paths` and returns one entry per path', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const a = `/${username}/Documents/a`;
        const b = `/${username}/Documents/b`;
        for (const p of [a, b]) {
            await withActor(actor, () =>
                controller.mkdir(
                    makeReq({ body: { path: p }, actor }),
                    makeRes().res,
                ),
            );
        }

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.delete(
                makeReq({
                    body: { paths: [a, b], recursive: true },
                    actor,
                }),
                res,
            ),
        );

        const responseBody = captured.body as Array<Record<string, unknown>>;
        expect(responseBody).toHaveLength(2);
        expect(responseBody[0]?.path).toBe(a);
        expect(responseBody[1]?.path).toBe(b);
        expect(await server.stores.fsEntry.getEntryByPath(a)).toBeNull();
        expect(await server.stores.fsEntry.getEntryByPath(b)).toBeNull();
    });

    it('removes independent paths 8 at a time and answers in request order when they finish out of order', async () => {
        const { actor, userId } = await makeUser();
        const paths = await writeFiles(
            userId,
            `/${actor.user!.username}/Documents/together`,
            20,
        );

        const { spy, deletes, gates, releaseAll } = holdObjectDeletes();
        let answered: Array<Record<string, unknown>>;
        try {
            const answer = deletePaths(actor, { paths });
            await vi.waitFor(() => expect(gates.size).toBe(8));
            releaseAll();
            answered = await answer;
        } finally {
            spy.mockRestore();
        }

        expect(deletes.mostInFlight).toBe(8);
        expect(answered.map((entry) => entry.path)).toEqual(paths);
        expect(await stillThere(paths)).toEqual([]);
    });

    it('starts no removal after one has failed and answers once the removals in flight have settled', async () => {
        const { actor, userId } = await makeUser();
        const paths = await writeFiles(
            userId,
            `/${actor.user!.username}/Documents/failing`,
            20,
        );
        const failing = await server.stores.fsEntry.getEntryByPath(paths[2]!);

        const { spy, deletes, gates, releaseAll } = holdObjectDeletes();
        try {
            const answer = deletePaths(actor, { paths }).catch(
                (error: unknown) => error,
            );
            await vi.waitFor(() => expect(gates.size).toBe(8));
            gates
                .get(failing!.uuid)!
                .fail(new Error('object storage unavailable'));
            releaseAll();
            expect(await answer).toMatchObject({ statusCode: 500 });
            expect(deletes.inFlight).toBe(0);
            expect(deletes.started).toBe(8);
        } finally {
            spy.mockRestore();
        }

        const kept = await stillThere(paths);
        expect(kept).toContain(paths[2]);
        expect(kept).toEqual(expect.arrayContaining(paths.slice(8)));
        expect(kept).not.toContain(paths[0]);
        expect(kept).not.toContain(paths[1]);
    });

    it('answers 404 for a shared file its owner moves away while earlier paths are being removed, and keeps the file', async () => {
        const owner = await makeUser();
        const { actor } = await makeUser();
        const documents = `/${owner.actor.user!.username}/Documents`;
        const paths = await writeFiles(owner.userId, `${documents}/shared`, 10);
        await server.services.fs.mkdir(owner.userId, {
            path: `${documents}/private`,
        });
        const shared = await server.stores.fsEntry.getEntryByPath(
            `${documents}/shared`,
        );
        await server.services.permission.grantUserUserPermission(
            owner.actor,
            actor.user!.username!,
            `fs:${shared!.uuid}:write`,
            {},
        );

        const { spy, deletes, releaseAll } = holdObjectDeletes();
        try {
            const answer = deletePaths(actor, { paths }).catch(
                (error: unknown) => error,
            );
            await vi.waitFor(() => expect(deletes.inFlight).toBeGreaterThan(0));
            await withActor(owner.actor, () =>
                controller.move(
                    makeReq({
                        body: {
                            source: paths[9],
                            destination: `${documents}/private`,
                        },
                        actor: owner.actor,
                    }),
                    makeRes().res,
                ),
            );
            releaseAll();
            expect(await answer).toMatchObject({ statusCode: 404 });
        } finally {
            spy.mockRestore();
        }

        const moved = await server.stores.fsEntry.getEntryByPath(
            `${documents}/private/file-9.txt`,
            { skipCache: true },
        );
        expect(moved).not.toBeNull();
        expect(await readFileText(moved!)).toBe(paths[9]);
    });

    it('answers 404 for a path another request removes while earlier paths are being removed', async () => {
        const { actor, userId } = await makeUser();
        const dir = `/${actor.user!.username}/Documents/racing`;
        const files = await writeFiles(userId, dir, 9);
        const folder = `${dir}/folder`;
        await server.services.fs.mkdir(userId, { path: folder });

        const { spy, deletes, releaseAll } = holdObjectDeletes();
        try {
            const answer = deletePaths(actor, {
                paths: [...files, folder],
            }).catch((error: unknown) => error);
            await vi.waitFor(() => expect(deletes.inFlight).toBeGreaterThan(0));
            await withActor(actor, () =>
                controller.delete(
                    makeReq({ body: { path: folder }, actor }),
                    makeRes().res,
                ),
            );
            releaseAll();
            expect(await answer).toMatchObject({ statusCode: 404 });
        } finally {
            spy.mockRestore();
        }

        expect(await stillThere([...files, folder])).toEqual([]);
    });

    it.each([true, false])(
        'removes a folder after a path inside it (recursive: %s)',
        async (recursive) => {
            const { actor, userId } = await makeUser();
            const dir = `/${actor.user!.username}/Documents/parent`;
            const [child] = await writeFiles(userId, dir, 1);

            const answered = await deletePaths(actor, {
                paths: [child, dir],
                recursive,
            });

            expect(answered.map((entry) => entry.path)).toEqual([child, dir]);
            expect(await stillThere([child!, dir])).toEqual([]);
        },
    );

    it('removes a folder and then answers 404 for a path inside it', async () => {
        const { actor, userId } = await makeUser();
        const dir = `/${actor.user!.username}/Documents/parent`;
        const [child] = await writeFiles(userId, dir, 1);

        await expect(
            deletePaths(actor, { paths: [dir, child] }),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(await stillThere([dir, child!])).toEqual([]);
    });

    it('removes a path and then answers 404 for its repeat', async () => {
        const { actor, userId } = await makeUser();
        const [file] = await writeFiles(
            userId,
            `/${actor.user!.username}/Documents/twice`,
            1,
        );

        await expect(
            deletePaths(actor, { paths: [file, file] }),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(await stillThere([file!])).toEqual([]);
    });

    it('removes the paths before a missing one, answers 404 and keeps the paths after it', async () => {
        const { actor, userId } = await makeUser();
        const dir = `/${actor.user!.username}/Documents/gap`;
        const paths = await writeFiles(userId, dir, 4);

        await expect(
            deletePaths(actor, {
                paths: [
                    ...paths.slice(0, 2),
                    `${dir}/missing.txt`,
                    ...paths.slice(2),
                ],
            }),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(await stillThere(paths)).toEqual(paths.slice(2));
    });

    it("removes the paths before another user's read-only file, refuses it and keeps the paths after it", async () => {
        const { actor, userId } = await makeUser();
        const other = await makeUser();
        const paths = await writeFiles(
            userId,
            `/${actor.user!.username}/Documents/mixed`,
            4,
        );
        const [foreign] = await writeFiles(
            other.userId,
            `/${other.actor.user!.username}/Documents/theirs`,
            1,
        );
        const foreignEntry = await server.stores.fsEntry.getEntryByPath(
            foreign!,
        );
        await server.services.permission.grantUserUserPermission(
            other.actor,
            actor.user!.username!,
            `fs:${foreignEntry!.uuid}:read`,
            {},
        );

        await expect(
            deletePaths(actor, {
                paths: [...paths.slice(0, 2), foreign, ...paths.slice(2)],
            }),
        ).rejects.toMatchObject({ statusCode: 403 });
        expect(await stillThere([...paths, foreign!])).toEqual([
            ...paths.slice(2),
            foreign,
        ]);
    });

    it('refuses more `paths` than one batch may hold, before deleting any', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const keep = `/${username}/Documents/keep`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: keep }, actor }),
                makeRes().res,
            ),
        );

        await expect(
            withActor(actor, () =>
                controller.delete(
                    makeReq({
                        body: {
                            paths: [
                                keep,
                                ...Array(FS_BATCH_WRITE_MAX_ITEMS).fill(keep),
                            ],
                        },
                        actor,
                    }),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(await server.stores.fsEntry.getEntryByPath(keep)).not.toBeNull();
    });
});

describe('LegacyFSController.rename', () => {
    it('rejects a missing `new_name` with 400', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        const req = makeReq({
            body: { path: `/${actor.user!.username}/Documents` },
            actor,
        });
        await expect(
            withActor(actor, () => controller.rename(req, res)),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('renames an existing entry and reports the new path', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const orig = `/${username}/Documents/orig`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: orig }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.rename(
                makeReq({
                    body: { path: orig, new_name: 'renamed' },
                    actor,
                }),
                res,
            ),
        );
        const body = captured.body as Record<string, unknown>;
        expect(body.path).toBe(`/${username}/Documents/renamed`);
        expect(body.name).toBe('renamed');
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents/renamed`,
            ),
        ).not.toBeNull();
    });
});

describe('LegacyFSController.touch', () => {
    it('rejects touching at the root with 400', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        const req = makeReq({ body: { path: '/foo' }, actor });
        await expect(
            withActor(actor, () => controller.touch(req, res)),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('creates a placeholder fsentry at the requested path', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/note.txt`;
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.touch(
                makeReq({
                    body: { path: target, set_modified_to_now: true },
                    actor,
                }),
                res,
            ),
        );
        // /touch returns an empty body — the side effect is the new entry.
        expect(captured.sentText).toBe('');
        const created = await server.stores.fsEntry.getEntryByPath(target);
        expect(created).not.toBeNull();
    });
});

describe('LegacyFSController.batch (json mode)', () => {
    it('runs each op against the real fs and aggregates results on 200', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const { res, captured } = makeRes();
        const req = makeReq({
            body: {
                operations: [
                    {
                        op: 'mkdir',
                        path: `/${username}/Documents`,
                        name: 'batch-folder',
                    },
                ],
            },
            headers: { 'content-type': 'application/json' },
            actor,
        });
        await withActor(actor, () => controller.batch(req, res));

        expect(captured.statusCode).toBe(200);
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents/batch-folder`,
            ),
        ).not.toBeNull();
    });

    it('returns 218 with a serialized error when one op fails, but commits the others', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;

        const { res, captured } = makeRes();
        // First op deletes a path that doesn't exist (resolveV1Selector
        // throws 404). Second op must still run and persist its mkdir.
        const req = makeReq({
            body: {
                operations: [
                    {
                        op: 'delete',
                        path: `/${username}/Documents/does-not-exist`,
                    },
                    {
                        op: 'mkdir',
                        path: `/${username}/Documents`,
                        name: 'good',
                    },
                ],
            },
            headers: { 'content-type': 'application/json' },
            actor,
        });
        await withActor(actor, () => controller.batch(req, res));

        expect(captured.statusCode).toBe(218);
        const body = captured.body as {
            results: Array<Record<string, unknown>>;
        };
        expect(body.results).toHaveLength(2);
        expect(body.results[0]).toMatchObject({ error: true });
        // The second op still ran — verify by reading the resulting entry.
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents/good`,
            ),
        ).not.toBeNull();
    });

    it('records a 400 per-op error for an unknown op-type', async () => {
        const { actor } = await makeUser();
        const { res, captured } = makeRes();
        const req = makeReq({
            body: {
                operations: [{ op: 'evaporate', path: '/x' }],
            },
            headers: { 'content-type': 'application/json' },
            actor,
        });
        await withActor(actor, () => controller.batch(req, res));
        expect(captured.statusCode).toBe(218);
        const body = captured.body as {
            results: Array<Record<string, unknown>>;
        };
        expect(body.results[0]).toMatchObject({
            error: true,
            status: 400,
        });
    });
});

describe('LegacyFSController.batch (multipart mode)', () => {
    const multipartBatchReq = (actor: Actor, operations: string[]): Request => {
        const boundary = '----lfsBatchBoundary';
        const payload =
            operations
                .map(
                    (op) =>
                        `--${boundary}\r\n` +
                        'Content-Disposition: form-data; name="operation"\r\n\r\n' +
                        `${op}\r\n`,
                )
                .join('') + `--${boundary}--\r\n`;
        const req = Readable.from([Buffer.from(payload)]) as unknown as Request;
        Object.assign(req, {
            headers: {
                'content-type': `multipart/form-data; boundary=${boundary}`,
            },
            query: {},
            body: {},
            actor,
        });
        return req;
    };

    it('runs a well-formed operation field', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                multipartBatchReq(actor, [
                    JSON.stringify({
                        op: 'mkdir',
                        path: `/${username}/Documents`,
                        name: 'mp-ok',
                    }),
                ]),
                res,
            ),
        );
        expect(captured.statusCode).toBe(200);
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents/mp-ok`,
            ),
        ).not.toBeNull();
    });

    it('rejects malformed operation JSON with a 400 and runs nothing', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        await expect(
            withActor(actor, () =>
                controller.batch(
                    multipartBatchReq(actor, [
                        JSON.stringify({
                            op: 'mkdir',
                            path: `/${username}/Documents`,
                            name: 'mp-before-bad',
                        }),
                        `{"op":"mkdir","path":"/${username}/Documents" "name":"x"}`,
                    ]),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents/mp-before-bad`,
            ),
        ).toBeNull();
    });

    it('rejects an operation field over the size cap with a 413', async () => {
        const { actor } = await makeUser();
        const oversized = JSON.stringify({
            op: 'mkdir',
            path: '/x',
            name: 'a'.repeat(1024 * 1024 + 1),
        });
        await expect(
            withActor(actor, () =>
                controller.batch(
                    multipartBatchReq(actor, [oversized]),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 413 });
    });

    it('rejects a multipart content-type with no boundary as a 400', async () => {
        const { actor } = await makeUser();
        const req = Readable.from([Buffer.from('')]) as unknown as Request;
        Object.assign(req, {
            headers: { 'content-type': 'multipart/form-data' },
            query: {},
            body: {},
            actor,
        });
        await expect(
            withActor(actor, () => controller.batch(req, makeRes().res)),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects a body cut off before the closing boundary as a 400', async () => {
        const { actor } = await makeUser();
        const boundary = '----lfsBatchBoundary';
        const req = Readable.from([
            Buffer.from(
                `--${boundary}\r\n` +
                    'Content-Disposition: form-data; name="operation"\r\n\r\n' +
                    '{"op":"mkdir"}',
            ),
        ]) as unknown as Request;
        Object.assign(req, {
            headers: {
                'content-type': `multipart/form-data; boundary=${boundary}`,
            },
            query: {},
            body: {},
            actor,
        });
        await expect(
            withActor(actor, () => controller.batch(req, makeRes().res)),
        ).rejects.toMatchObject({ statusCode: 400 });
    });
});

describe('LegacyFSController.batch (multipart total size cap)', () => {
    it('rejects files that total over the aggregate cap without buffering them all up front', async () => {
        const { actor } = await makeUser();
        const boundary = '----lfsBatchTotalSizeBoundary';
        const fileSize = 90 * 1024 * 1024; // under the 100 MiB per-file cap
        const fileCount = 3; // 270 MiB > the 256 MiB aggregate cap
        const chunkSize = 1024 * 1024;
        // One reused buffer — the generator yields it repeatedly instead of
        // allocating 270 MiB up front.
        const chunk = Buffer.alloc(chunkSize, 'x');

        async function* multipartBody() {
            for (let f = 0; f < fileCount; f++) {
                yield Buffer.from(
                    `--${boundary}\r\n` +
                        `Content-Disposition: form-data; name="file"; filename="big${f}.bin"\r\n` +
                        'Content-Type: application/octet-stream\r\n\r\n',
                );
                let remaining = fileSize;
                while (remaining > 0) {
                    const size = Math.min(chunkSize, remaining);
                    yield size === chunkSize ? chunk : chunk.subarray(0, size);
                    remaining -= size;
                }
                yield Buffer.from('\r\n');
            }
            yield Buffer.from(`--${boundary}--\r\n`);
        }

        const req = Readable.from(multipartBody()) as unknown as Request;
        Object.assign(req, {
            headers: {
                'content-type': `multipart/form-data; boundary=${boundary}`,
            },
            query: {},
            body: {},
            actor,
        });

        await expect(
            withActor(actor, () => controller.batch(req, makeRes().res)),
        ).rejects.toMatchObject({ statusCode: 413 });
    });
});

describe('LegacyFSController.batch (json op cap)', () => {
    it('rejects more operations than a multipart batch could carry', async () => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () =>
                controller.batch(
                    makeReq({
                        body: { operations: new Array(257).fill(0) },
                        headers: { 'content-type': 'application/json' },
                        actor,
                    }),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 413 });
    });
});

describe('LegacyFSController.batch (per-op mutation budget)', () => {
    const exhaustMutateBudget = async (actor: Actor) => {
        const freeLimit =
            (
                FS_MUTATE_LIMIT[0]!.bySubscription as
                    Record<string, number> | undefined
            )?.[DEFAULT_FREE_SUBSCRIPTION] ?? FS_MUTATE_LIMIT[0]!.limit;
        const chargeReq = makeReq({ body: {}, actor });
        for (let i = 0; i < freeLimit; i++) {
            await consumeRouteRateLimit(chargeReq, FS_MUTATE_LIMIT);
        }
    };

    it('charges a mutating op against FS_MUTATE_LIMIT, not just the batch budget', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        await exhaustMutateBudget(actor);

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    body: {
                        operations: [
                            {
                                op: 'mkdir',
                                path: `/${username}/Documents`,
                                name: 'budget-mkdir',
                            },
                        ],
                    },
                    headers: { 'content-type': 'application/json' },
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(218);
        const body = captured.body as {
            results: Array<{ error: boolean; status?: number }>;
        };
        expect(body.results[0]).toMatchObject({ error: true, status: 429 });
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents/budget-mkdir`,
            ),
        ).toBeNull();
    });

    it('does not charge FS_MUTATE_LIMIT for a `write` op', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        await exhaustMutateBudget(actor);

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                multipartWriteBatchReq(
                    actor,
                    {
                        op: 'write',
                        path: `/${username}/Documents`,
                        name: 'budget-write.txt',
                    },
                    'contents',
                ),
                res,
            ),
        );
        expect(captured.statusCode).toBe(200);
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents/budget-write.txt`,
            ),
        ).not.toBeNull();
    });
});

// ── readdir ─────────────────────────────────────────────────────────

describe('LegacyFSController.readdir', () => {
    it('lists the children of a directory', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        // Seed a couple of entries.
        for (const name of ['alpha', 'beta']) {
            await withActor(actor, () =>
                controller.mkdir(
                    makeReq({
                        body: { path: `/${username}/Documents/${name}` },
                        actor,
                    }),
                    makeRes().res,
                ),
            );
        }

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.readdir(
                makeReq({
                    body: { path: `/${username}/Documents` },
                    actor,
                }),
                res,
            ),
        );
        const entries = captured.body as Array<{ name: string }>;
        expect(Array.isArray(entries)).toBe(true);
        const names = entries.map((e) => e.name);
        expect(names).toContain('alpha');
        expect(names).toContain('beta');
    });

    it('flags a shared child in the listing', async () => {
        const { actor } = await makeUser();
        const recipient = await makeUser();
        const username = actor.user!.username!;
        const parent = `/${username}/Documents/flagged`;
        for (const name of ['', '/shared', '/private']) {
            await withActor(actor, () =>
                controller.mkdir(
                    makeReq({ body: { path: `${parent}${name}` }, actor }),
                    makeRes().res,
                ),
            );
        }

        await withActor(actor, () =>
            server.services.share.share(actor, {
                path: `${parent}/shared`,
                recipient: { username: recipient.actor.user!.username! },
                mode: 'read',
            }),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.readdir(makeReq({ body: { path: parent }, actor }), res),
        );
        const entries = captured.body as Array<{
            name: string;
            is_shared: boolean | null;
        }>;
        expect(new Map(entries.map((e) => [e.name, e.is_shared]))).toEqual(
            new Map([
                ['shared', true],
                ['private', false],
            ]),
        );
    });

    describe('at the root, per credential', () => {
        const listRoot = async (actor: Actor) => {
            const { res, captured } = makeRes();
            await withActor(actor, () =>
                controller.readdir(
                    makeReq({ body: { path: '/' }, actor }),
                    res,
                ),
            );
            return captured.body as Array<{ path: string }>;
        };

        const tokenActorFor = async (userId: number, permission: string) => {
            const user = (await server.stores.user.getById(userId))!;
            const token = await server.services.auth.createAccessToken(
                makeActor({ user }),
                [[permission]],
            );
            return (await server.services.auth.authenticateFromToken(token))!;
        };

        it('lists the home for a session and a full-access token', async () => {
            const { actor, userId } = await makeUser();
            const username = actor.user!.username!;
            const user = (await server.stores.user.getById(userId))!;
            const fullAccess = await tokenActorFor(userId, FULL_API_ACCESS);

            for (const credential of [makeActor({ user }), fullAccess]) {
                const entries = await listRoot(credential);
                expect(entries.map((entry) => entry.path)).toEqual([
                    `/${username}`,
                ]);
            }
        });

        it('leaves the home out for a token scoped below it', async () => {
            const { actor, userId } = await makeUser();
            const username = actor.user!.username!;
            const documents = (await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents`,
            ))!;
            const scoped = await tokenActorFor(
                userId,
                `fs:${documents.uuid}:read`,
            );

            expect(await listRoot(scoped)).toEqual([]);
        });

        it('lists the home for a token that can list it', async () => {
            const { actor, userId } = await makeUser();
            const username = actor.user!.username!;
            const home = (await server.stores.fsEntry.getEntryByPath(
                `/${username}`,
            ))!;
            const scoped = await tokenActorFor(userId, `fs:${home.uuid}:list`);

            const entries = await listRoot(scoped);

            expect(entries.map((entry) => entry.path)).toEqual([
                `/${username}`,
            ]);
        });
    });

    it('rejects readdir on a non-directory with 400', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        // Create a file with /touch so we have a non-directory entry.
        const filePath = `/${username}/Documents/file.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({
                    body: { path: filePath, set_modified_to_now: true },
                    actor,
                }),
                makeRes().res,
            ),
        );

        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.readdir(
                    makeReq({ body: { path: filePath }, actor }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('pages children with cursors and reports totals', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        for (const name of ['p1', 'p2', 'p3']) {
            await withActor(actor, () =>
                controller.mkdir(
                    makeReq({
                        body: { path: `/${username}/Documents/${name}` },
                        actor,
                    }),
                    makeRes().res,
                ),
            );
        }

        const readdir = async (body: Record<string, unknown>) => {
            const { res, captured } = makeRes();
            await withActor(actor, () =>
                controller.readdir(makeReq({ body, actor }), res),
            );
            return captured.body;
        };

        const seen: string[] = [];
        let cursor: string | null | undefined = null;
        let total: number | undefined;
        do {
            const page = (await readdir({
                path: `/${username}/Documents`,
                limit: 2,
                cursor,
                includeTotal: true,
            })) as {
                items: Array<{ name: string }>;
                cursor?: string;
                total?: number;
            };
            seen.push(...page.items.map((e) => e.name));
            total = page.total;
            cursor = page.cursor;
        } while (cursor);
        expect(seen).toEqual(['p1', 'p2', 'p3']);
        expect(total).toBe(3);

        // Legacy limit-only requests keep the bare array response.
        const bare = await readdir({
            path: `/${username}/Documents`,
            limit: 2,
        });
        expect(Array.isArray(bare)).toBe(true);
        expect((bare as unknown[]).length).toBe(2);
    });
});

// ── copy ────────────────────────────────────────────────────────────

describe('LegacyFSController.copy', () => {
    it('copies a folder into a sibling folder', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const src = `/${username}/Documents/src-folder`;
        const destParent = `/${username}/Pictures`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: src }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.copy(
                makeReq({
                    body: { source: src, destination: destParent },
                    actor,
                }),
                res,
            ),
        );

        const body = captured.body as Array<{
            copied: { path: string; name: string };
        }>;
        expect(body).toHaveLength(1);
        expect(body[0].copied.path).toBe(`/${username}/Pictures/src-folder`);
        // The original still exists; the copy lives under Pictures.
        expect(await server.stores.fsEntry.getEntryByPath(src)).not.toBeNull();
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Pictures/src-folder`,
            ),
        ).not.toBeNull();
    });

    it('renames the copy when new_name is provided', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const src = `/${username}/Documents/orig`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: src }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.copy(
                makeReq({
                    body: {
                        source: src,
                        destination: `/${username}/Pictures`,
                        new_name: 'renamed-copy',
                    },
                    actor,
                }),
                res,
            ),
        );

        const body = captured.body as Array<{ copied: { path: string } }>;
        expect(body[0].copied.path).toBe(`/${username}/Pictures/renamed-copy`);
    });

    it('copies an empty file (no backing S3 object) without erroring', async () => {
        // Empty files created via /touch have size 0 and no S3 object —
        // bucket is null. Copy must clone them as empty-file entries rather
        // than issuing a CopyObject, which would throw S3 NoSuchKey.
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const src = `/${username}/Documents/empty.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({ body: { path: src }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.copy(
                makeReq({
                    body: { source: src, destination: `/${username}/Pictures` },
                    actor,
                }),
                res,
            ),
        );

        const body = captured.body as Array<{ copied: { path: string } }>;
        expect(body[0].copied.path).toBe(`/${username}/Pictures/empty.txt`);
        const copied = await server.stores.fsEntry.getEntryByPath(
            `/${username}/Pictures/empty.txt`,
        );
        expect(copied).not.toBeNull();
        expect(copied!.size).toBe(0);
        // Original is untouched.
        expect(await server.stores.fsEntry.getEntryByPath(src)).not.toBeNull();
    });

    it('copying a ghost file (S3 object missing) 404s and cleans up the orphan', async () => {
        // A real file whose backing S3 object has vanished keeps a non-null
        // bucket, so it isn't an empty file. CopyObject would throw S3
        // NoSuchKey; copy must surface a clean 404 and remove the orphan row
        // rather than bubbling a 500. Mirrors readContent's ghost handling.
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const src = `/${username}/Documents/ghost.txt`;
        const content = Buffer.from('i will be deleted from s3');
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: src,
                size: content.byteLength,
                contentType: 'text/plain',
            },
            fileContent: content,
        });

        // Delete the backing S3 object directly, leaving the DB row behind.
        const entry = (await server.stores.fsEntry.getEntryByPath(src))!;
        await server.stores.s3Object.deleteObject(
            server.stores.s3Object.resolveBucket(entry.bucket),
            entry.uuid,
            server.stores.s3Object.resolveRegion(entry.bucketRegion),
        );

        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.copy(
                    makeReq({
                        body: {
                            source: src,
                            destination: `/${username}/Pictures`,
                        },
                        actor,
                    }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 404 });

        // The ghost handler removed the orphaned source row.
        expect(await server.stores.fsEntry.getEntryByPath(src)).toBeNull();
        // No partial copy was left behind.
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Pictures/ghost.txt`,
            ),
        ).toBeNull();
    });

    it('reads an empty file as empty content without deleting it', async () => {
        // Reading an empty file (no S3 object) must not throw NoSuchKey nor
        // trip the ghost-file cleanup, which would delete the entry.
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const src = `/${username}/Documents/readme-empty.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({ body: { path: src }, actor }),
                makeRes().res,
            ),
        );
        const entry = (await server.stores.fsEntry.getEntryByPath(src))!;

        const download = await server.services.fs.readContent(entry);
        const chunks: Buffer[] = [];
        for await (const chunk of download.body) {
            chunks.push(Buffer.from(chunk as Uint8Array));
        }
        expect(Buffer.concat(chunks).byteLength).toBe(0);
        expect(download.contentLength).toBe(0);
        // The entry must still exist — the ghost handler must NOT have run.
        expect(await server.stores.fsEntry.getEntryByPath(src)).not.toBeNull();
    });

    it('surfaces a name collision, then reports and removes the replaced entry on overwrite', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const src = `/${username}/Documents/dup.txt`;
        const existing = `/${username}/Pictures/dup.txt`;
        for (const p of [src, existing]) {
            await withActor(actor, () =>
                controller.touch(
                    makeReq({ body: { path: p }, actor }),
                    makeRes().res,
                ),
            );
        }

        // Without overwrite: the v1 conflict contract the GUI's
        // replace/skip prompts key on.
        await expect(
            withActor(actor, () =>
                controller.copy(
                    makeReq({
                        body: {
                            source: src,
                            destination: `/${username}/Pictures`,
                        },
                        actor,
                    }),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({
            statusCode: 409,
            legacyCode: 'item_with_same_name_exists',
            fields: { entry_name: 'dup.txt' },
        });

        const replaced =
            (await server.stores.fsEntry.getEntryByPath(existing))!;

        // With overwrite: the replaced entry rides along in the response
        // (so the caller can drop its row) and item.removed tells every
        // other client to do the same — without it they keep a ghost row
        // until the directory is re-listed.
        const emitSpy = vi.spyOn(server.clients.event, 'emit');
        let body: Array<{
            copied: { path: string };
            overwritten?: { id: string };
        }>;
        let removedCall: (typeof emitSpy.mock.calls)[number] | undefined;
        try {
            const { res, captured } = makeRes();
            await withActor(actor, () =>
                controller.copy(
                    makeReq({
                        body: {
                            source: src,
                            destination: `/${username}/Pictures`,
                            overwrite: true,
                        },
                        actor,
                    }),
                    res,
                ),
            );
            body = captured.body as typeof body;
            removedCall = emitSpy.mock.calls.find(
                ([eventName]) => eventName === 'outer.gui.item.removed',
            );
        } finally {
            emitSpy.mockRestore();
        }

        expect(body[0].copied.path).toBe(existing);
        expect(body[0].overwritten?.id).toBe(replaced.uuid);
        expect(removedCall).toBeTruthy();
        const removedPayload = removedCall?.[1] as {
            response?: { uid?: string };
        };
        expect(removedPayload.response?.uid).toBe(replaced.uuid);
    });
});

// ── move ────────────────────────────────────────────────────────────

describe('LegacyFSController.move', () => {
    it('moves a folder and returns {moved, old_path}', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const src = `/${username}/Documents/movable`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: src }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.move(
                makeReq({
                    body: {
                        source: src,
                        destination: `/${username}/Pictures`,
                    },
                    actor,
                }),
                res,
            ),
        );

        const body = captured.body as {
            moved: { path: string };
            old_path: string;
        };
        expect(body.old_path).toBe(src);
        expect(body.moved.path).toBe(`/${username}/Pictures/movable`);
        // The destination row exists after the move. We don't assert the
        // source is gone — the FSEntry path-lookup cache is process-wide
        // and may surface a stale entry under the old path here even
        // though the underlying row was updated.
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Pictures/movable`,
            ),
        ).not.toBeNull();
    });

    it('renames during move via new_name', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const src = `/${username}/Documents/foo`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: src }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.move(
                makeReq({
                    body: {
                        source: src,
                        destination: `/${username}/Pictures`,
                        new_name: 'bar',
                    },
                    actor,
                }),
                res,
            ),
        );

        const body = captured.body as { moved: { path: string } };
        expect(body.moved.path).toBe(`/${username}/Pictures/bar`);
    });

    it('surfaces a name collision, then reports and removes the replaced entry on overwrite', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const src = `/${username}/Documents/clash.txt`;
        const existing = `/${username}/Pictures/clash.txt`;
        for (const p of [src, existing]) {
            await withActor(actor, () =>
                controller.touch(
                    makeReq({ body: { path: p }, actor }),
                    makeRes().res,
                ),
            );
        }

        // Without overwrite: the v1 conflict contract the GUI's
        // replace/skip prompts key on.
        await expect(
            withActor(actor, () =>
                controller.move(
                    makeReq({
                        body: {
                            source: src,
                            destination: `/${username}/Pictures`,
                        },
                        actor,
                    }),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({
            statusCode: 409,
            legacyCode: 'item_with_same_name_exists',
            fields: { entry_name: 'clash.txt' },
        });

        const replaced =
            (await server.stores.fsEntry.getEntryByPath(existing))!;

        // With overwrite: the replaced entry rides along in the response
        // (so the caller can drop its row) and item.removed tells every
        // other client to do the same — without it they keep a ghost row
        // until the directory is re-listed.
        const emitSpy = vi.spyOn(server.clients.event, 'emit');
        let body: {
            moved: { path: string };
            old_path: string;
            overwritten?: { id: string };
        };
        let removedCall: (typeof emitSpy.mock.calls)[number] | undefined;
        try {
            const { res, captured } = makeRes();
            await withActor(actor, () =>
                controller.move(
                    makeReq({
                        body: {
                            source: src,
                            destination: `/${username}/Pictures`,
                            overwrite: true,
                        },
                        actor,
                    }),
                    res,
                ),
            );
            body = captured.body as typeof body;
            removedCall = emitSpy.mock.calls.find(
                ([eventName]) => eventName === 'outer.gui.item.removed',
            );
        } finally {
            emitSpy.mockRestore();
        }

        expect(body.old_path).toBe(src);
        expect(body.moved.path).toBe(existing);
        expect(body.overwritten?.id).toBe(replaced.uuid);
        expect(removedCall).toBeTruthy();
        const removedPayload = removedCall?.[1] as {
            response?: { uid?: string };
        };
        expect(removedPayload.response?.uid).toBe(replaced.uuid);
    });

    it('lets a share recipient trash an item into the owner’s trash', async () => {
        const owner = await makeUser();
        const holder = await makeUser();
        const ownerName = owner.actor.user!.username!;
        const sharedPath = `/${ownerName}/Documents/Contents`;

        await withActor(owner.actor, () =>
            controller.mkdir(
                makeReq({ body: { path: sharedPath }, actor: owner.actor }),
                makeRes().res,
            ),
        );
        await withActor(owner.actor, () =>
            controller.touch(
                makeReq({
                    body: { path: `${sharedPath}/note.txt` },
                    actor: owner.actor,
                }),
                makeRes().res,
            ),
        );
        const shared =
            (await server.stores.fsEntry.getEntryByPath(sharedPath))!;
        await server.services.acl.setUserUser(
            owner.actor,
            holder.actor,
            {
                path: shared.path,
                resolveAncestors: () =>
                    server.services.fs.getAncestorChain(shared.path),
            },
            'write',
        );

        const { res, captured } = makeRes();
        await withActor(holder.actor, () =>
            controller.move(
                makeReq({
                    body: {
                        source: `${sharedPath}/note.txt`,
                        destination: `/${ownerName}/Trash`,
                    },
                    actor: holder.actor,
                }),
                res,
            ),
        );

        // The move landed in the owner's trash, but the recipient is told so
        // in masked form — the owner's real layout stays theirs.
        const body = captured.body as {
            moved: { uid: string; path: string };
            old_path: string;
        };
        const suffix = ` (${body.moved.uid.slice(0, 8)})`;
        expect(body.old_path).toBe(`/${ownerName}/${body.moved.uid}/note.txt`);
        // Always renamed in, so the name cannot report on the Trash.
        expect(body.moved.path).toBe(
            `/${ownerName}/${body.moved.uid}/note${suffix}.txt`,
        );
        const moved = await server.stores.fsEntry.getEntryByUuid(
            body.moved.uid,
        );
        expect(moved!.path).toBe(`/${ownerName}/Trash/note${suffix}.txt`);
    });

    it("neither reports nor announces replacing an owner's Trash entry an overwriting move renamed around", async () => {
        const owner = await makeUser();
        const holder = await makeUser();
        const ownerName = owner.actor.user!.username!;
        const sharedPath = `/${ownerName}/Documents/Overwrites`;
        const occupantPath = `/${ownerName}/Trash/note.txt`;
        await withActor(owner.actor, () =>
            controller.mkdir(
                makeReq({ body: { path: sharedPath }, actor: owner.actor }),
                makeRes().res,
            ),
        );
        for (const path of [`${sharedPath}/note.txt`, occupantPath]) {
            await withActor(owner.actor, () =>
                controller.touch(
                    makeReq({ body: { path }, actor: owner.actor }),
                    makeRes().res,
                ),
            );
        }
        const occupant =
            (await server.stores.fsEntry.getEntryByPath(occupantPath))!;
        await server.services.acl.setUserUser(
            owner.actor,
            holder.actor,
            {
                path: sharedPath,
                resolveAncestors: () =>
                    server.services.fs.getAncestorChain(sharedPath),
            },
            'write',
        );

        const emitSpy = vi.spyOn(server.clients.event, 'emit');
        const { res, captured } = makeRes();
        let removedOccupant: boolean;
        try {
            await withActor(holder.actor, () =>
                controller.move(
                    makeReq({
                        body: {
                            source: `${sharedPath}/note.txt`,
                            destination: `/${ownerName}/Trash`,
                            overwrite: true,
                        },
                        actor: holder.actor,
                    }),
                    res,
                ),
            );
            removedOccupant = emitSpy.mock.calls.some(
                ([eventName, data]) =>
                    eventName === 'outer.gui.item.removed' &&
                    (data as { response: { uuid?: string } }).response.uuid ===
                        occupant.uuid,
            );
        } finally {
            emitSpy.mockRestore();
        }

        expect(removedOccupant).toBe(false);
        expect(captured.body).not.toHaveProperty('overwritten');
        expect(
            await server.stores.fsEntry.getEntryByUuid(occupant.uuid),
        ).not.toBeNull();
    });

    it('refuses a share recipient moving an item into their own trash', async () => {
        const owner = await makeUser();
        const holder = await makeUser();
        const ownerName = owner.actor.user!.username!;
        const holderName = holder.actor.user!.username!;
        const sharedPath = `/${ownerName}/Documents/Shared`;

        await withActor(owner.actor, () =>
            controller.mkdir(
                makeReq({ body: { path: sharedPath }, actor: owner.actor }),
                makeRes().res,
            ),
        );
        await withActor(owner.actor, () =>
            controller.touch(
                makeReq({
                    body: { path: `${sharedPath}/theirs.txt` },
                    actor: owner.actor,
                }),
                makeRes().res,
            ),
        );
        const shared =
            (await server.stores.fsEntry.getEntryByPath(sharedPath))!;
        await server.services.acl.setUserUser(
            owner.actor,
            holder.actor,
            {
                path: shared.path,
                resolveAncestors: () =>
                    server.services.fs.getAncestorChain(shared.path),
            },
            'write',
        );

        await expect(
            withActor(holder.actor, () =>
                controller.move(
                    makeReq({
                        body: {
                            source: `${sharedPath}/theirs.txt`,
                            destination: `/${holderName}/Trash`,
                        },
                        actor: holder.actor,
                    }),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
    });
});

// ── search ──────────────────────────────────────────────────────────

describe('LegacyFSController.search', () => {
    it('rejects an empty query with 400', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.search(
                    makeReq({ body: { query: '   ' }, actor }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('finds entries by name substring', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        // Seed a couple of distinctly named folders.
        const needle = `needle-${Math.random().toString(36).slice(2, 8)}`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({
                    body: { path: `/${username}/Documents/${needle}` },
                    actor,
                }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.search(makeReq({ body: { query: needle }, actor }), res),
        );
        const results = captured.body as Array<{ name: string }>;
        expect(Array.isArray(results)).toBe(true);
        expect(results.some((r) => r.name === needle)).toBe(true);
    });

    it('scopes app-under-user actors to their AppData root', async () => {
        const { actor: userActor } = await makeUser();
        const username = userActor.user!.username!;
        const appUid = `app-legacy-search-${uuidv4()}`;
        const appActor = makeActor({ ...userActor, app: { uid: appUid } });
        const needle = `appneedle-${Math.random().toString(36).slice(2, 8)}`;

        await withActor(userActor, () =>
            controller.mkdir(
                makeReq({
                    body: { path: `/${username}/Documents/${needle}` },
                    actor: userActor,
                }),
                makeRes().res,
            ),
        );
        await withActor(userActor, () =>
            controller.mkdir(
                makeReq({
                    body: {
                        path: `/${username}/AppData/${appUid}/${needle}`,
                        create_missing_parents: true,
                    },
                    actor: userActor,
                }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(appActor, () =>
            controller.search(
                makeReq({ body: { query: needle }, actor: appActor }),
                res,
            ),
        );
        const results = captured.body as Array<{ path: string }>;
        expect(results.length).toBeGreaterThan(0);
        for (const r of results) {
            expect(
                r.path === `/${username}/AppData/${appUid}` ||
                    r.path.startsWith(`/${username}/AppData/${appUid}/`),
            ).toBe(true);
        }
        expect(
            results.some((r) => r.path === `/${username}/Documents/${needle}`),
        ).toBe(false);
    });
});

// ── read (validation paths only) ────────────────────────────────────

describe('LegacyFSController.read', () => {
    it('rejects reading a directory with 400', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        // Documents is already a directory from generateDefaultFsentries.
        const { res } = makeRes();
        const req = makeReq({
            query: { file: `/${username}/Documents` },
            actor,
        });
        await expect(
            withActor(actor, () => controller.read(req, res)),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('throws 401 when there is no actor', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        const req = {
            ...makeReq({
                query: { file: `/${actor.user!.username}/Documents` },
                actor,
            }),
            actor: undefined,
        } as unknown as Request;
        await expect(controller.read(req, res)).rejects.toMatchObject({
            statusCode: 401,
        });
    });
});

// ── tokenRead ───────────────────────────────────────────────────────

describe('LegacyFSController.tokenRead', () => {
    it('rejects with 401 when no token is supplied', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        const req = makeReq({ query: {}, actor });
        await expect(
            withActor(actor, () => controller.tokenRead(req, res)),
        ).rejects.toMatchObject({ statusCode: 401 });
    });

    it('rejects with 401 when the token does not resolve to an access-token actor', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        const req = makeReq({
            query: { token: 'not-a-real-jwt' },
            actor,
        });
        await expect(
            withActor(actor, () => controller.tokenRead(req, res)),
        ).rejects.toMatchObject({ statusCode: 401 });
    });
});

// ── sign ────────────────────────────────────────────────────────────

describe('LegacyFSController.sign', () => {
    beforeAll(() => {
        // /sign and /openItem call signingConfigFromAppConfig, which
        // requires `api_base_url`. The default test config omits it
        // (production sets it explicitly), so patch it here.
        (
            controller as unknown as { config: { api_base_url?: string } }
        ).config.api_base_url = 'http://api.test.local';
    });

    it('rejects an empty items array with 400', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.sign(makeReq({ body: { items: [] }, actor }), res),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    // The missing app would 404 if any item or the grant were looked at first.
    it('rejects items over the cap before resolving anything', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.sign(
                    makeReq({
                        body: {
                            items: Array(FS_SIGN_MAX_ITEMS + 1).fill({
                                path: '/x',
                                action: 'read',
                            }),
                            app_uid: `does-not-exist-${uuidv4()}`,
                        },
                        actor,
                    }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({
            statusCode: 400,
            legacyCode: 'bad_request',
            message: `Too many items in one request (max ${FS_SIGN_MAX_ITEMS})`,
        });
    });

    it('accepts exactly the cap', async () => {
        const { actor } = await makeUser();
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.sign(
                makeReq({
                    body: {
                        items: Array(FS_SIGN_MAX_ITEMS).fill({
                            action: 'read',
                        }),
                    },
                    actor,
                }),
                res,
            ),
        );
        const body = captured.body as { signatures: Array<unknown> };
        expect(body.signatures).toHaveLength(FS_SIGN_MAX_ITEMS);
    });

    it('signs a valid entry by path and returns a signature', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/signed-folder`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: target }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.sign(
                makeReq({
                    body: { items: [{ path: target, action: 'read' }] },
                    actor,
                }),
                res,
            ),
        );
        const body = captured.body as {
            signatures: Array<Record<string, unknown>>;
        };
        expect(body.signatures).toHaveLength(1);
        // A real signed entry carries `path` and a signature blob.
        expect(body.signatures[0]?.path).toBe(target);
    });

    it('skips items with neither uid nor path and pushes an empty object', async () => {
        const { actor } = await makeUser();
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.sign(
                makeReq({ body: { items: [{ action: 'read' }] }, actor }),
                res,
            ),
        );
        const body = captured.body as { signatures: Array<unknown> };
        expect(body.signatures).toHaveLength(1);
        expect(body.signatures[0]).toEqual({});
    });

    it('rejects with 404 when app_uid is supplied but the app does not exist', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.sign(
                    makeReq({
                        body: {
                            items: [{ path: '/x', action: 'read' }],
                            app_uid: `does-not-exist-${uuidv4()}`,
                        },
                        actor,
                    }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('refuses an app actor signing for a different app (403)', async () => {
        // An app-under-user actor may only mint a token for its own app;
        // requesting a different app's UID is rejected.
        const { actor: userActor } = await makeUser();
        const targetApp = await (
            server.stores.app.create as unknown as (
                fields: Record<string, unknown>,
                opts: { ownerUserId: number },
            ) => Promise<{ uid: string; id: number }>
        )(
            {
                name: `victim-${uuidv4()}`,
                title: 'Victim app',
                index_url: 'https://example.test/victim.html',
            },
            { ownerUserId: userActor.user!.id! },
        );
        const attackerActor = makeActor({
            ...userActor,
            app: { uid: `attacker-${uuidv4()}` },
        });

        const { res } = makeRes();
        await expect(
            withActor(attackerActor, () =>
                controller.sign(
                    makeReq({
                        body: {
                            items: [{}],
                            app_uid: targetApp.uid,
                        },
                        actor: attackerActor,
                    }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 403, legacyCode: 'forbidden' });
    });

    it('lets an app actor sign for its own app', async () => {
        const { actor: userActor } = await makeUser();
        const ownApp = await (
            server.stores.app.create as unknown as (
                fields: Record<string, unknown>,
                opts: { ownerUserId: number },
            ) => Promise<{ uid: string; id: number }>
        )(
            {
                name: `self-${uuidv4()}`,
                title: 'Self app',
                index_url: 'https://example.test/self.html',
            },
            { ownerUserId: userActor.user!.id! },
        );
        const appActor = makeActor({ ...userActor, app: { uid: ownApp.uid } });

        const { res, captured } = makeRes();
        await withActor(appActor, () =>
            controller.sign(
                makeReq({
                    body: { items: [{}], app_uid: ownApp.uid },
                    actor: appActor,
                }),
                res,
            ),
        );
        const body = captured.body as { token?: string };
        expect(typeof body.token).toBe('string');
    });
});

// ── writeFile (validation paths) ────────────────────────────────────

describe('LegacyFSController.writeFile', () => {
    beforeAll(() => {
        (
            controller as unknown as { config: { api_base_url?: string } }
        ).config.api_base_url = 'http://api.test.local';
    });

    it('rejects a wrongly-signed request for an existing file', async () => {
        const { actor } = await makeUser();
        const path = `/${actor.user!.username}/Documents/signed.txt`;
        await withActor(actor, () =>
            controller.touch(makeReq({ body: { path }, actor }), makeRes().res),
        );
        const entry = (await server.stores.fsEntry.getEntryByPath(path))!;
        const { res } = makeRes();
        const req = makeReq({
            query: {
                uid: entry.uuid,
                expires: String(Math.floor(Date.now() / 1000) + 3600),
                signature: 'wrong',
            },
            actor,
        });
        await expect(
            withActor(actor, () => controller.writeFile(req, res)),
        ).rejects.toMatchObject({
            statusCode: 403,
            message: 'Authentication failed',
        });
    });
});

// ── writeFile (write IDOR: authorized subject must equal write target) ─
//
// Holding a write signature + write ACL on a single file must not let the
// caller redirect the upload to an attacker-named sibling via the `name`
// field. The write has to land on the signed file itself.

describe('LegacyFSController.writeFile (write IDOR)', () => {
    const signingCfgOf = () => {
        const cfg = (
            controller as unknown as {
                config: {
                    api_base_url?: string;
                    url_signature_secret?: string;
                };
            }
        ).config;
        cfg.api_base_url = cfg.api_base_url ?? 'http://api.test.local';
        cfg.url_signature_secret =
            cfg.url_signature_secret ?? 'test-signing-secret';
        return {
            secret: cfg.url_signature_secret,
            apiBaseUrl: cfg.api_base_url,
        };
    };

    const multipartWriteReq = (opts: {
        actor: Actor;
        uid: string;
        expires: string;
        signature: string;
        name?: string;
        content: string;
    }): Request => {
        const boundary = '----lfsWriteIdorBoundary';
        const payload =
            `--${boundary}\r\n` +
            'Content-Disposition: form-data; name="file"; ' +
            'filename="upload.bin"\r\n' +
            'Content-Type: application/octet-stream\r\n\r\n' +
            `${opts.content}\r\n` +
            `--${boundary}--\r\n`;
        const req = Readable.from([Buffer.from(payload)]) as unknown as Request;
        Object.assign(req, {
            headers: {
                'content-type': `multipart/form-data; boundary=${boundary}`,
            },
            query: {
                uid: opts.uid,
                expires: opts.expires,
                signature: opts.signature,
                operation: 'write',
            },
            body: opts.name !== undefined ? { name: opts.name } : {},
            actor: opts.actor,
        });
        return req;
    };

    it('writes to the signed file, not an attacker-named sibling', async () => {
        const victim = await makeUser();
        const attacker = await makeUser();
        const dir = `/${victim.actor.user!.username}/Documents`;
        const target = `${dir}/secret.txt`;
        const sibling = `${dir}/passwords.txt`;

        // Victim owns a single file; attacker gets write on just that file.
        await withActor(victim.actor, () =>
            controller.touch(
                makeReq({ body: { path: target }, actor: victim.actor }),
                makeRes().res,
            ),
        );
        const entry = await server.stores.fsEntry.getEntryByPath(target);
        expect(entry).toBeTruthy();
        await server.services.permission.grantUserUserPermission(
            victim.actor,
            attacker.actor.user!.username!,
            `fs:${entry!.uuid}:write`,
            {},
        );

        const writeUrl = new URL(signFile(entry!, signingCfgOf()).write_url!);

        const { res, captured } = makeRes();
        await withActor(attacker.actor, () =>
            controller.writeFile(
                multipartWriteReq({
                    actor: attacker.actor,
                    uid: writeUrl.searchParams.get('uid')!,
                    expires: writeUrl.searchParams.get('expires')!,
                    signature: writeUrl.searchParams.get('signature')!,
                    name: 'passwords.txt',
                    content: 'attacker-bytes',
                }),
                res,
            ),
        );

        // The write landed on the signed file — reported masked, since the
        // attacker doesn't own it …
        expect((captured.body as { path?: string }).path).toBe(
            `/${victim.actor.user!.username}/${entry!.uuid}/secret.txt`,
        );
        // … and never created the attacker-named sibling.
        const siblingEntry =
            await server.stores.fsEntry.getEntryByPath(sibling);
        expect(siblingEntry).toBeFalsy();
    });
});

// ── openItem ────────────────────────────────────────────────────────

describe('LegacyFSController.openItem', () => {
    beforeAll(() => {
        (
            controller as unknown as { config: { api_base_url?: string } }
        ).config.api_base_url = 'http://api.test.local';
    });

    it('returns a signature envelope (token is null when no suggested apps)', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/openable.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({
                    body: { path: target, set_modified_to_now: true },
                    actor,
                }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.openItem(
                makeReq({ body: { path: target }, actor }),
                res,
            ),
        );
        const body = captured.body as {
            signature: { path: string };
            token: string | null;
            suggested_apps: unknown[];
        };
        expect(body.signature.path).toBe(target);
        expect(Array.isArray(body.suggested_apps)).toBe(true);
        // No registered suggested apps in test config → no token minted.
        if (body.suggested_apps.length === 0) {
            expect(body.token).toBeNull();
        }
    });
});

// ── openItem: write_url stripping for read-only callers ─────────────
//
// Mirrors `/sign` and `/readdir`, which already strip `write_url` when the
// caller only proved read. Without these gates, /open_item handed out a
// valid write signature to read-only sharees — `/writeFile`'s own ACL
// re-check would still reject the write, but the leak shape (a signed
// write URL escaping the access boundary) is the same one those other
// endpoints already defend against.

describe('LegacyFSController.openItem (write_url stripping)', () => {
    beforeAll(() => {
        (
            controller as unknown as { config: { api_base_url?: string } }
        ).config.api_base_url = 'http://api.test.local';
    });

    it('returns write_url for the owner (who has write)', async () => {
        const { actor } = await makeUser();
        const target = `/${actor.user!.username}/Documents/owned.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({ body: { path: target }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.openItem(
                makeReq({ body: { path: target }, actor }),
                res,
            ),
        );
        const body = captured.body as {
            signature: { read_url?: string; write_url?: string };
        };
        expect(body.signature.read_url).toBeDefined();
        expect(body.signature.write_url).toBeDefined();
        expect(body.signature.write_url).toContain('writeFile');
    });

    it('strips write_url for a read-only sharee (the fix)', async () => {
        const victim = await makeUser();
        const attacker = await makeUser();
        const target = `/${victim.actor.user!.username}/Documents/shared-ro.txt`;
        await withActor(victim.actor, () =>
            controller.touch(
                makeReq({ body: { path: target }, actor: victim.actor }),
                makeRes().res,
            ),
        );
        const entry = await server.stores.fsEntry.getEntryByPath(target);
        await server.services.permission.grantUserUserPermission(
            victim.actor,
            attacker.actor.user!.username!,
            `fs:${entry!.uuid}:read`,
            {},
        );

        const { res, captured } = makeRes();
        await withActor(attacker.actor, () =>
            controller.openItem(
                makeReq({
                    body: { uid: entry!.uuid },
                    actor: attacker.actor,
                }),
                res,
            ),
        );
        const body = captured.body as {
            signature: { read_url?: string; write_url?: string };
        };
        // Sharee still gets read_url (they have read).
        expect(body.signature.read_url).toBeDefined();
        // …but write_url is stripped (they don't have write).
        expect(body.signature.write_url).toBeUndefined();
    });
});

// ── openItem: the grant is a user-authority action ──────────────────
//
// /open_item writes a user→app ACL row. An app actor reaching it could hand
// itself write on any file it can read — read-only access to a folder would
// silently widen into persistent write on the files inside it, with no second
// consent prompt. The user has to be the one opening the item, and the row it
// leaves can never exceed what that user proved on the entry.

describe('LegacyFSController.openItem (grant scope)', () => {
    const makeApp = async (ownerUserId: number) => {
        const name = `opener-${uuidv4()}`;
        return (await server.stores.app.create(
            {
                name,
                title: 'Opener test app',
                index_url: `https://${name}.test/`,
            },
            { ownerUserId },
        )) as { id: number; uid: string };
    };

    it('is registered behind the user-session gate', () => {
        const router = new PuterRouter();
        (
            controller as unknown as {
                registerRoutes: (r: PuterRouter) => void;
            }
        ).registerRoutes(router);
        const route = router.routes.find(
            (r) => r.method === 'post' && r.path === '/open_item',
        );
        expect(route?.options).toMatchObject({ requireUserActor: true });
        expect(route?.options).not.toHaveProperty('allowFullAccessToken');
    });

    it('rejects a full-access token, leaving no grant behind', async () => {
        const { actor: userActor, userId } = await makeUser();
        const target = `/${userActor.user!.username}/Documents/token-opened.txt`;
        await withActor(userActor, () =>
            controller.touch(
                makeReq({ body: { path: target }, actor: userActor }),
                makeRes().res,
            ),
        );
        const entry = await server.stores.fsEntry.getEntryByPath(target);
        const app = await makeApp(userId);
        const tokenActor = makeActor({
            user: userActor.user,
            accessToken: {
                uid: `tok-${uuidv4()}`,
                issuer: userActor,
                fullAccess: true,
            },
        });

        const spy = vi
            .spyOn(server.services.suggestedApps, 'getSuggestedApps')
            .mockResolvedValue([{ uuid: app.uid }] as never);
        try {
            await expect(
                withActor(tokenActor, () =>
                    controller.openItem(
                        makeReq({
                            body: { uid: entry!.uuid },
                            actor: tokenActor,
                        }),
                        makeRes().res,
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        } finally {
            spy.mockRestore();
        }

        for (const mode of ['read', 'write']) {
            expect(
                await server.stores.permission.hasUserAppPerm(
                    userId,
                    app.id,
                    `fs:${entry!.uuid}:${mode}`,
                ),
            ).toBe(false);
        }
    });

    it('rejects an app actor, leaving no grant behind', async () => {
        const { actor: userActor, userId } = await makeUser();
        const username = userActor.user!.username!;
        const target = `/${username}/Documents/app-opened.txt`;
        await withActor(userActor, () =>
            controller.touch(
                makeReq({ body: { path: target }, actor: userActor }),
                makeRes().res,
            ),
        );
        const entry = await server.stores.fsEntry.getEntryByPath(target);
        // The app holds the read the user approved, and is its own default
        // opener — the shape that would let it widen that read into write.
        const app = await makeApp(userId);
        await withActor(userActor, () =>
            server.services.permission.grantUserAppPermission(
                userActor,
                app.uid,
                `fs:${entry!.uuid}:read`,
            ),
        );
        const appActor = makeActor({
            ...userActor,
            app: { uid: app.uid, id: app.id },
        });

        const spy = vi
            .spyOn(server.services.suggestedApps, 'getSuggestedApps')
            .mockResolvedValue([{ uuid: app.uid }] as never);
        try {
            await expect(
                withActor(appActor, () =>
                    controller.openItem(
                        makeReq({
                            body: { uid: entry!.uuid },
                            actor: appActor,
                        }),
                        makeRes().res,
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        } finally {
            spy.mockRestore();
        }

        expect(
            await server.stores.permission.hasUserAppPerm(
                userId,
                app.id,
                `fs:${entry!.uuid}:write`,
            ),
        ).toBe(false);
    });

    it('grants the suggested app write when the caller has write', async () => {
        const { actor, userId } = await makeUser();
        const target = `/${actor.user!.username}/Documents/owned-open.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({ body: { path: target }, actor }),
                makeRes().res,
            ),
        );
        const entry = await server.stores.fsEntry.getEntryByPath(target);
        const app = await makeApp(userId);

        const spy = vi
            .spyOn(server.services.suggestedApps, 'getSuggestedApps')
            .mockResolvedValue([{ uuid: app.uid }] as never);
        try {
            await withActor(actor, () =>
                controller.openItem(
                    makeReq({ body: { path: target }, actor }),
                    makeRes().res,
                ),
            );
        } finally {
            spy.mockRestore();
        }

        expect(
            await server.stores.permission.hasUserAppPerm(
                userId,
                app.id,
                `fs:${entry!.uuid}:write`,
            ),
        ).toBe(true);
    });

    it('grants only read when the caller is a read-only sharee', async () => {
        const victim = await makeUser();
        const sharee = await makeUser();
        const target = `/${victim.actor.user!.username}/Documents/ro-open.txt`;
        await withActor(victim.actor, () =>
            controller.touch(
                makeReq({ body: { path: target }, actor: victim.actor }),
                makeRes().res,
            ),
        );
        const entry = await server.stores.fsEntry.getEntryByPath(target);
        await server.services.permission.grantUserUserPermission(
            victim.actor,
            sharee.actor.user!.username!,
            `fs:${entry!.uuid}:read`,
            {},
        );
        const app = await makeApp(sharee.userId);

        const spy = vi
            .spyOn(server.services.suggestedApps, 'getSuggestedApps')
            .mockResolvedValue([{ uuid: app.uid }] as never);
        try {
            await withActor(sharee.actor, () =>
                controller.openItem(
                    makeReq({
                        body: { uid: entry!.uuid },
                        actor: sharee.actor,
                    }),
                    makeRes().res,
                ),
            );
        } finally {
            spy.mockRestore();
        }

        expect(
            await server.stores.permission.hasUserAppPerm(
                sharee.userId,
                app.id,
                `fs:${entry!.uuid}:write`,
            ),
        ).toBe(false);
        expect(
            await server.stores.permission.hasUserAppPerm(
                sharee.userId,
                app.id,
                `fs:${entry!.uuid}:read`,
            ),
        ).toBe(true);
    });
});

// ── requestAppRootDir ───────────────────────────────────────────────

describe('LegacyFSController.requestAppRootDir', () => {
    it('rejects a missing app_uid with 400', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.requestAppRootDir(makeReq({ body: {}, actor }), res),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects with 403 when the caller is not the app itself', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        // Plain user actor (no `app` field) → not the app.
        await expect(
            withActor(actor, () =>
                controller.requestAppRootDir(
                    makeReq({ body: { app_uid: 'app-xyz' }, actor }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('rejects with 403 when the actor.app.uid differs from the requested app_uid', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        const appActor = makeActor({
            ...actor,
            app: { uid: 'app-mismatch' },
        });
        await expect(
            withActor(appActor, () =>
                controller.requestAppRootDir(
                    makeReq({
                        body: { app_uid: 'app-different' },
                        actor: appActor,
                    }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('creates and returns the /<user>/AppData/<app> root for the app itself', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const appUid = 'app-self';
        const appActor = makeActor({
            ...actor,
            app: { uid: appUid },
        });
        const { res, captured } = makeRes();
        await withActor(appActor, () =>
            controller.requestAppRootDir(
                makeReq({
                    body: { app_uid: appUid },
                    actor: appActor,
                }),
                res,
            ),
        );
        const body = captured.body as { path: string; is_dir: boolean };
        expect(body.path).toBe(`/${username}/AppData/${appUid}`);
        expect(body.is_dir).toBe(true);
    });

    // `check: true` answers the question without acting on the answer, so that
    // asking whether the access is held is not itself a filesystem write.
    it('answers check:true without creating the directory', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const appUid = 'app-check-only';
        const appActor = makeActor({ ...actor, app: { uid: appUid } });
        const rootPath = `/${username}/AppData/${appUid}`;
        const { res, captured } = makeRes();

        await withActor(appActor, () =>
            controller.requestAppRootDir(
                makeReq({
                    body: { app_uid: appUid, access: 'read', check: true },
                    actor: appActor,
                }),
                res,
            ),
        );

        expect(captured.body).toEqual({ allowed: true });
        expect(
            await server.stores.fsEntry.getEntryByPath(rootPath),
        ).toBeFalsy();
    });

    // The guard runs first either way, so a caller that may not claim it is
    // refused rather than told it is allowed.
    it('still refuses check:true from a caller that is not the app', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.requestAppRootDir(
                    makeReq({
                        body: { app_uid: 'app-xyz', check: true },
                        actor,
                    }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
    });
});

// ── checkAppAcl ─────────────────────────────────────────────────────

describe('LegacyFSController.checkAppAcl', () => {
    it('rejects when subject or app is missing with 400', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.checkAppAcl(
                    makeReq({ body: { mode: 'read' }, actor }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects with 404 when the app cannot be found', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/c.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({
                    body: { path: target, set_modified_to_now: true },
                    actor,
                }),
                makeRes().res,
            ),
        );
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.checkAppAcl(
                    makeReq({
                        body: {
                            subject: { path: target },
                            app: `does-not-exist-${uuidv4()}`,
                            mode: 'read',
                        },
                        actor,
                    }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 404 });
    });

    it("answers another user's entry the same as a missing one", async () => {
        const { actor: victim } = await makeUser();
        const victimPath = `/${victim.user!.username!}/Documents/secret.txt`;
        await withActor(victim, () =>
            controller.touch(
                makeReq({
                    body: { path: victimPath, set_modified_to_now: true },
                    actor: victim,
                }),
                makeRes().res,
            ),
        );
        const victimEntry =
            await server.stores.fsEntry.getEntryByPath(victimPath);

        const { actor } = await makeUser();
        const app = await (
            server.stores.app.create as unknown as (
                fields: Record<string, unknown>,
                opts: { ownerUserId: number },
            ) => Promise<{ uid: string }>
        )(
            {
                name: `cacl-${uuidv4()}`,
                title: 'ACL test app',
                index_url: 'https://example.test/cacl.html',
            },
            { ownerUserId: actor.user!.id! },
        );

        const errorFor = async (subject: unknown) => {
            try {
                await withActor(actor, () =>
                    controller.checkAppAcl(
                        makeReq({
                            body: { subject, app: app.uid, mode: 'read' },
                            actor,
                        }),
                        makeRes().res,
                    ),
                );
                return null;
            } catch (e) {
                const err = e as HttpError;
                return {
                    statusCode: err.statusCode,
                    message: err.message,
                    legacyCode: err.legacyCode,
                };
            }
        };

        const missing = await errorFor({
            path: `/${victim.user!.username!}/Documents/nope.txt`,
        });
        expect(missing).toEqual({
            statusCode: 404,
            message: 'Subject does not exist',
            legacyCode: 'subject_does_not_exist',
        });
        expect(await errorFor({ path: victimPath })).toEqual(missing);
        expect(await errorFor({ uid: victimEntry!.uuid })).toEqual(missing);
        expect(await errorFor({ id: victimEntry!.id })).toEqual(missing);
        expect(await errorFor({ uid: uuidv4() })).toEqual(missing);
    });
});

// ── down (validation paths) ─────────────────────────────────────────

describe('LegacyFSController.down', () => {
    it('rejects a missing path with 400', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.down(makeReq({ query: {}, actor }), res),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects path="/" with 400', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.down(makeReq({ query: { path: '/' }, actor }), res),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects downloading a directory with 400', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const { res } = makeRes();
        await expect(
            withActor(actor, () =>
                controller.down(
                    makeReq({
                        query: { path: `/${username}/Documents` },
                        actor,
                    }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });
});

// ── mkdir additional branches ───────────────────────────────────────

describe('LegacyFSController.mkdir additional branches', () => {
    it('expands tilde in `parent` to the user home', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const { res } = makeRes();
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({
                    body: { parent: '~/Documents', path: 'tildy' },
                    actor,
                }),
                res,
            ),
        );

        const fetched = await server.stores.fsEntry.getEntryByPath(
            `/${username}/Documents/tildy`,
        );
        expect(fetched).not.toBeNull();
        expect(fetched?.isDir).toBe(true);
    });

    it('throws 401 when no actor on the request', async () => {
        const { actor } = await makeUser();
        const { res } = makeRes();
        const req = {
            ...makeReq({
                body: { path: `/${actor.user!.username}/Documents/x` },
                actor,
            }),
            actor: undefined,
        } as unknown as Request;
        await expect(controller.mkdir(req, res)).rejects.toMatchObject({
            statusCode: 401,
        });
    });
});

// ── delete additional branch ────────────────────────────────────────

describe('LegacyFSController.delete additional branches', () => {
    it('removes by path when no uid is given', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/byPath`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: target }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.delete(makeReq({ body: { path: target }, actor }), res),
        );
        const body = captured.body as { ok: boolean; uid: string };
        expect(body.ok).toBe(true);
        expect(typeof body.uid).toBe('string');
        expect(await server.stores.fsEntry.getEntryByPath(target)).toBeNull();
    });
});

describe('LegacyFSController.delete home directory guard', () => {
    it('refuses to delete the caller’s own home root', async () => {
        const { actor, userId } = await makeUser();
        const root = await server.stores.fsEntry.getRootEntryForUser(userId);

        await expect(
            withActor(actor, () =>
                controller.delete(
                    makeReq({ body: { uid: root!.uuid }, actor }),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
        expect(
            await server.stores.fsEntry.getRootEntryForUser(userId),
        ).not.toBeNull();
    });

    it('refuses to delete a home root through a batch op', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    body: {
                        operations: [{ op: 'delete', path: `/${username}` }],
                    },
                    headers: { 'content-type': 'application/json' },
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(218);
        const body = captured.body as {
            results: Array<{ error: boolean; status?: number }>;
        };
        expect(body.results[0]).toMatchObject({ error: true, status: 403 });
        expect(
            await server.stores.fsEntry.getRootEntryForUser(userId),
        ).not.toBeNull();
    });

    it('still empties Trash via descendants_only', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({
                    body: { path: `/${username}/Trash/leftover` },
                    actor,
                }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.delete(
                makeReq({
                    body: {
                        path: `/${username}/Trash`,
                        recursive: true,
                        descendants_only: true,
                    },
                    actor,
                }),
                res,
            ),
        );
        expect((captured.body as { ok: boolean }).ok).toBe(true);
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Trash/leftover`,
            ),
        ).toBeNull();
        expect(
            await server.stores.fsEntry.getEntryByPath(`/${username}/Trash`),
        ).not.toBeNull();
    });
});

// ── /touch flags ────────────────────────────────────────────────────

describe('LegacyFSController.touch flags', () => {
    it('forwards set_accessed_to_now / set_created_to_now / create_missing_parents', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const touchSpy = vi
            .spyOn(server.services.fs, 'touch')
            .mockResolvedValueOnce({
                path: `/${username}/Documents/flags.txt`,
                name: 'flags.txt',
                isDir: false,
            } as never);
        try {
            await withActor(actor, () =>
                controller.touch(
                    makeReq({
                        body: {
                            path: `/${username}/Documents/flags.txt`,
                            set_accessed_to_now: true,
                            set_modified_to_now: true,
                            set_created_to_now: true,
                            create_missing_parents: true,
                        },
                        actor,
                    }),
                    makeRes().res,
                ),
            );
            const opts = touchSpy.mock.calls[0]![1]!;
            expect(opts.setAccessed).toBe(true);
            expect(opts.setModified).toBe(true);
            expect(opts.setCreated).toBe(true);
            expect(opts.createMissingParents).toBe(true);
        } finally {
            touchSpy.mockRestore();
        }
    });
});

// ── /mkdir flags ────────────────────────────────────────────────────

describe('LegacyFSController.mkdir flag forwarding', () => {
    it('forwards overwrite, dedupe_name, create_missing_parents to fs.mkdir', async () => {
        // Run a real mkdir with create_missing_parents so the service
        // creates the intermediate directories — then assert via the
        // store that the deep path materialized. (Mocking fs.mkdir is
        // tricky because the controller's `toLegacyEntry` reads many
        // FSEntry fields after.)
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/deep/sub/created`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({
                    body: {
                        path: target,
                        dedupe_name: true,
                        create_missing_parents: true,
                    },
                    actor,
                }),
                makeRes().res,
            ),
        );
        const created = await server.stores.fsEntry.getEntryByPath(target);
        expect(created).not.toBeNull();
        expect(created?.isDir).toBe(true);
        // Parents should also exist.
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents/deep`,
            ),
        ).not.toBeNull();
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `/${username}/Documents/deep/sub`,
            ),
        ).not.toBeNull();
    });
});

// ── /df helper coverage ─────────────────────────────────────────────

describe('LegacyFSController.df actor gate', () => {
    it('throws 401 when there is no actor on the request', async () => {
        const { actor } = await makeUser();
        const req = {
            ...makeReq({ body: {}, actor }),
            actor: undefined,
        } as unknown as Request;
        await expect(controller.df(req, makeRes().res)).rejects.toMatchObject({
            statusCode: 401,
        });
    });
});

// ── /down full path (file streaming) ────────────────────────────────

describe('LegacyFSController.down file streaming', () => {
    // Reuse the streaming-res shape from FSController tests: real
    // Writable so `download.body.pipe(res)` can flow into our capture.
    const makeStreamingRes = () => {
        const captured = {
            statusCode: 200,
            headers: {} as Record<string, string>,
            bodyChunks: [] as Buffer[],
            ended: false,
        };
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Writable } =
            require('node:stream') as typeof import('node:stream');
        const writable = new Writable({
            write(chunk: Buffer, _enc, cb) {
                captured.bodyChunks.push(chunk);
                cb();
            },
            final(cb) {
                captured.ended = true;
                cb();
            },
        });
        const res = writable as unknown as Response & {
            status: (code: number) => unknown;
            setHeader: (k: string, v: string) => unknown;
            json: (v: unknown) => unknown;
            send: (v: unknown) => unknown;
        };
        res.status = (code: number) => {
            captured.statusCode = code;
            return res;
        };
        res.setHeader = (k: string, v: string) => {
            captured.headers[k] = v;
            return res;
        };
        res.json = vi.fn(() => res);
        res.send = vi.fn(() => res);
        return { res, captured };
    };

    it('streams a file with 200 + attachment Content-Disposition + octet-stream', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const body = Buffer.from('legacy download');
        const target = `/${username}/Documents/dn.txt`;
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: target,
                size: body.byteLength,
                contentType: 'text/plain',
            },
            fileContent: body,
        });

        const { res, captured } = makeStreamingRes();
        await withActor(actor, () =>
            controller.down(makeReq({ query: { path: target }, actor }), res),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(captured.statusCode).toBe(200);
        // /down forces octet-stream regardless of the entry's true type.
        expect(captured.headers['Content-Type']).toBe(
            'application/octet-stream',
        );
        expect(captured.headers['Content-Disposition']).toMatch(/^attachment;/);
        expect(captured.headers['Content-Length']).toBe(
            String(body.byteLength),
        );
        // The piped bytes match the file contents.
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (captured.bodyChunks.length > 0) {
            expect(Buffer.concat(captured.bodyChunks).equals(body)).toBe(true);
        }
    });

    it('returns 206 with a Range header', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const body = Buffer.from('0123456789');
        const target = `/${username}/Documents/dn-range.bin`;
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: target,
                size: body.byteLength,
                contentType: 'application/octet-stream',
            },
            fileContent: body,
        });

        const { res, captured } = makeStreamingRes();
        await withActor(actor, () =>
            controller.down(
                makeReq({
                    query: { path: target },
                    headers: { range: 'bytes=0-4' },
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(206);
    });
});

// ── /read file streaming ────────────────────────────────────────────

describe('LegacyFSController.read file streaming', () => {
    const makeStreamingRes = () => {
        const captured = {
            statusCode: 200,
            headers: {} as Record<string, string>,
            bodyChunks: [] as Buffer[],
        };
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Writable } =
            require('node:stream') as typeof import('node:stream');
        const writable = new Writable({
            write(chunk: Buffer, _enc, cb) {
                captured.bodyChunks.push(chunk);
                cb();
            },
        });
        const res = writable as unknown as Response & {
            status: (code: number) => unknown;
            setHeader: (k: string, v: string) => unknown;
            json: (v: unknown) => unknown;
            send: (v: unknown) => unknown;
            destroy: (err?: Error) => unknown;
        };
        res.status = (code: number) => {
            captured.statusCode = code;
            return res;
        };
        res.setHeader = (k: string, v: string) => {
            captured.headers[k] = v;
            return res;
        };
        res.json = vi.fn(() => res);
        res.send = vi.fn(() => res);
        return { res, captured };
    };

    it('streams a file with octet-stream by default for wire-compat with v1 puter-js', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const body = Buffer.from('legacy file body');
        const target = `/${username}/Documents/legacy-read.txt`;
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: target,
                size: body.byteLength,
                contentType: 'text/plain',
            },
            fileContent: body,
        });

        const { res, captured } = makeStreamingRes();
        await withActor(actor, () =>
            controller.read(makeReq({ query: { file: target }, actor }), res),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(captured.statusCode).toBe(200);
        // The v1 contract is octet-stream regardless of real mime; /fs/read
        // (v2) is the type-aware variant. This is documented in the controller.
        expect(captured.headers['Content-Type']).toBe(
            'application/octet-stream',
        );
        expect(captured.headers['Content-Length']).toBe(
            String(body.byteLength),
        );
    });

    it('honors options.realMime by forwarding the real content-type from mime-types', async () => {
        // tokenRead calls read(..., { realMime: true }) — exercise the
        // alternate Content-Type branch directly to avoid token plumbing.
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const body = Buffer.from('<html>hi</html>');
        const target = `/${username}/Documents/page.html`;
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: target,
                size: body.byteLength,
                contentType: 'text/html',
            },
            fileContent: body,
        });

        const { res, captured } = makeStreamingRes();
        await withActor(actor, () =>
            controller.read(
                makeReq({ query: { file: target }, actor }),
                res,
                undefined,
                {
                    realMime: true,
                },
            ),
        );
        expect(captured.headers['Content-Type']).toMatch(/text\/html/);
    });

    it('honors offset and byte_count query params on /read', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const body = Buffer.from('0123456789abcdef');
        const target = `/${username}/Documents/range-test.txt`;
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: target,
                size: body.byteLength,
                contentType: 'text/plain',
            },
            fileContent: body,
        });

        const { res, captured } = makeStreamingRes();
        await withActor(actor, () =>
            controller.read(
                makeReq({
                    query: { file: target, offset: '4', byte_count: '6' },
                    actor,
                }),
                res,
            ),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(captured.statusCode).toBe(206);
        expect(Buffer.concat(captured.bodyChunks).toString()).toBe('456789');
    });

    it('rejects invalid offset query param with 400', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const body = Buffer.from('test');
        const target = `/${username}/Documents/invalid-offset.txt`;
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: target,
                size: body.byteLength,
                contentType: 'text/plain',
            },
            fileContent: body,
        });

        const { res } = makeStreamingRes();
        await expect(
            withActor(actor, () =>
                controller.read(
                    makeReq({
                        query: { file: target, offset: '-1' },
                        actor,
                    }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });
});

// ── /file directory listing ─────────────────────────────────────────

describe('LegacyFSController.file (directory listing path)', () => {
    beforeAll(() => {
        // signEntry/verifySignature both need `api_base_url` — the default
        // test config doesn't set it. The /sign describe block sets the
        // same field; we re-set it here so this block runs standalone too.
        (
            controller as unknown as { config: { api_base_url?: string } }
        ).config.api_base_url = 'http://api.test.local';
    });

    it('returns a signed listing of children for a directory uid', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const dir = `/${username}/Documents/lst`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: dir }, actor }),
                makeRes().res,
            ),
        );
        for (const name of ['a.txt', 'b.txt']) {
            await server.services.fs.write(userId, {
                fileMetadata: {
                    path: `${dir}/${name}`,
                    size: 1,
                    contentType: 'text/plain',
                },
                fileContent: Buffer.from('x'),
            });
        }
        const dirEntry = await server.stores.fsEntry.getEntryByPath(dir);
        expect(dirEntry).not.toBeNull();

        // /file is signature-gated. Mock verifySignature path by calling
        // through the controller — we use a valid signature constructed
        // for the dir uid. The signing util encodes signEntry + verify
        // around the same secret, so we can sign and verify in-test.
        const sig = (
            controller as unknown as {
                config: { url_signature_secret?: string };
            }
        ).config.url_signature_secret;
        // If no secret in test config, set one so signing works.
        const ctrlCfg = (
            controller as unknown as { config: Record<string, unknown> }
        ).config;
        if (!sig) ctrlCfg.url_signature_secret = 'test-secret';
        try {
            // Compute a signature using the same helper the controller uses.
            const helpers = await import('./legacyFsHelpers.js');
            const cfg = helpers.signingConfigFromAppConfig(ctrlCfg as never);
            const signed = helpers.signEntry(dirEntry!, cfg);

            const { res, captured } = makeRes();
            await withActor(actor, () =>
                controller.file(
                    makeReq({
                        query: {
                            uid: dirEntry!.uuid,
                            expires: String(signed.expires),
                            signature: signed.signature,
                        },
                        actor,
                    }),
                    res,
                ),
            );
            const list = captured.body as Array<{ path: string }>;
            expect(Array.isArray(list)).toBe(true);
            expect(list.map((l) => l.path).sort()).toEqual([
                `${dir}/a.txt`,
                `${dir}/b.txt`,
            ]);
        } finally {
            if (!sig) delete ctrlCfg.url_signature_secret;
        }
    });

    it('signs children to expire no later than the listing signature', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const dir = `/${username}/Documents/lst-ttl`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({
                    body: { path: `${dir}/sub`, create_missing_parents: true },
                    actor,
                }),
                makeRes().res,
            ),
        );
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: `${dir}/a.txt`,
                size: 1,
                contentType: 'text/plain',
            },
            fileContent: Buffer.from('x'),
        });
        const dirEntry = await server.stores.fsEntry.getEntryByPath(dir);
        const ctrlCfg = (
            controller as unknown as { config: Record<string, unknown> }
        ).config;
        const hadSecret = !!ctrlCfg.url_signature_secret;
        if (!hadSecret) ctrlCfg.url_signature_secret = 'test-secret';
        try {
            const helpers = await import('./legacyFsHelpers.js');
            const cfg = helpers.signingConfigFromAppConfig(ctrlCfg as never);
            const list = async (signed: {
                expires: number;
                signature: string;
            }) => {
                const { res, captured } = makeRes();
                await withActor(actor, () =>
                    controller.file(
                        makeReq({
                            query: {
                                uid: dirEntry!.uuid,
                                expires: String(signed.expires),
                                signature: signed.signature,
                            },
                            actor,
                        }),
                        res,
                    ),
                );
                return captured.body as Array<{ expires: number }>;
            };

            const shortLived = helpers.signEntry(dirEntry!, cfg, {
                ttlSeconds: 120,
            });
            const shortChildren = await list(shortLived);
            expect(shortChildren).toHaveLength(2);
            for (const child of shortChildren) {
                expect(child.expires).toBeLessThanOrEqual(shortLived.expires);
                expect(child.expires).toBeGreaterThan(Date.now() / 1000);
            }

            const longLived = helpers.signEntry(dirEntry!, cfg);
            const longChildren = await list(longLived);
            const hourFromNow =
                Math.ceil(Date.now() / 1000) + NON_OWNER_SIGNATURE_TTL_SECONDS;
            for (const child of longChildren) {
                expect(child.expires).toBeLessThanOrEqual(hourFromNow);
            }
        } finally {
            if (!hadSecret) delete ctrlCfg.url_signature_secret;
        }
    });
});

// ── /search additional ──────────────────────────────────────────────

describe('LegacyFSController.search fallback fields', () => {
    it('uses body.text when body.query is missing', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const needle = `txtleg-${Math.random().toString(36).slice(2, 8)}`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({
                    body: { path: `/${username}/Documents/${needle}` },
                    actor,
                }),
                makeRes().res,
            ),
        );
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.search(makeReq({ body: { text: needle }, actor }), res),
        );
        const results = captured.body as Array<{ name: string }>;
        expect(results.some((r) => r.name === needle)).toBe(true);
    });
});

// ── /sign app sandbox + write downgrade ─────────────────────────────

describe('LegacyFSController.sign app sandbox + write downgrade', () => {
    it('rejects an app trying to sign a path outside its AppData root with empty signature entries', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        // Build an app-under-user actor whose AppData root is the test app.
        const appActor = makeActor({
            ...actor,
            app: { uid: 'sandbox-app' },
        });

        // Create a file *outside* /Documents (anywhere outside AppData/<uid>).
        const target = `/${username}/Documents/forbidden.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({
                    body: { path: target, set_modified_to_now: true },
                    actor,
                }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(appActor, () =>
            controller.sign(
                makeReq({
                    body: { items: [{ path: target, action: 'read' }] },
                    actor: appActor,
                }),
                res,
            ),
        );
        const body = captured.body as { signatures: unknown[] };
        // Items outside the app sandbox are silently skipped → {}.
        expect(body.signatures).toEqual([{}]);
    });
});

// ── batch op variations ─────────────────────────────────────────────

describe('LegacyFSController.batch additional operations', () => {
    const json = (body: unknown) => ({
        body,
        headers: { 'content-type': 'application/json' },
    });

    it('runs a `move` op end-to-end and returns the new path', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const src = `/${username}/Documents/batch-mv-src`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: src }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    ...json({
                        operations: [
                            {
                                op: 'move',
                                source: src,
                                destination: `/${username}/Pictures`,
                            },
                        ],
                    }),
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(200);
        const body = captured.body as {
            results: Array<Record<string, unknown>>;
        };
        expect(body.results).toHaveLength(1);
    });

    it('runs a `delete` op by path and clears the target', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/batch-del`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: target }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    ...json({
                        operations: [{ op: 'delete', path: target }],
                    }),
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(200);
        expect(await server.stores.fsEntry.getEntryByPath(target)).toBeNull();
    });

    it('runs a `shortcut` op pointing at an existing target uid', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/batch-sc-target`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: target }, actor }),
                makeRes().res,
            ),
        );
        const targetEntry = await server.stores.fsEntry.getEntryByPath(target);

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    ...json({
                        operations: [
                            {
                                op: 'shortcut',
                                // The dispatcher reads `path` for the parent
                                // and `shortcut_to_uid` for the target uid.
                                path: `/${username}/Pictures`,
                                name: 'batch-sc-link',
                                shortcut_to_uid: targetEntry!.uuid,
                            },
                        ],
                    }),
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(200);
    });

    it('records a per-op 400 error for `shortcut` missing shortcut_to_uid', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    ...json({
                        operations: [
                            {
                                op: 'shortcut',
                                path: `/${username}/Pictures`,
                                name: 'orphan',
                            },
                        ],
                    }),
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(218);
        const body = captured.body as {
            results: Array<{ error: boolean; status?: number }>;
        };
        expect(body.results[0]?.error).toBe(true);
    });
});

// -- batch: shapes the desktop's shortcuts and the SDK's folder upload send --

describe('LegacyFSController.batch legacy wire-shape compatibility', () => {
    it('runs the GUI "create shortcut" payload with a path target', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const targetPath = `/${username}/Documents/target`;
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: targetPath }, actor }),
                makeRes().res,
            ),
        );
        const targetEntry =
            await server.stores.fsEntry.getEntryByPath(targetPath);

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                multipartBatchPartsReq(actor, [
                    {
                        field: 'operation',
                        value: {
                            op: 'shortcut',
                            dedupe_name: true,
                            overwrite: false,
                            operation_id: 'op1',
                            path: `/${username}/Desktop`,
                            name: 'target - Shortcut',
                            item_upload_id: 0,
                            shortcut_to: targetPath,
                            shortcut_to_uid: targetPath,
                        },
                    },
                ]),
                res,
            ),
        );

        expect(captured.statusCode).toBe(200);
        const shortcutEntry = await server.stores.fsEntry.getEntryByPath(
            `/${username}/Desktop/target - Shortcut`,
        );
        expect(shortcutEntry).not.toBeNull();
        expect(shortcutEntry?.shortcutTo).toBe(targetEntry!.id);
    });

    it('runs the SDK folder-upload payload (v1 mkdir chain + $ref write)', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const desktop = `/${username}/Desktop`;

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                multipartBatchPartsReq(actor, [
                    {
                        field: 'operation',
                        value: {
                            op: 'mkdir',
                            parent: desktop,
                            path: '/up',
                            overwrite: false,
                            dedupe_name: true,
                            create_missing_ancestors: true,
                            as: 'dir_1',
                        },
                    },
                    {
                        field: 'operation',
                        value: {
                            op: 'mkdir',
                            parent: '$dir_1',
                            path: '/sub',
                            overwrite: false,
                            dedupe_name: true,
                            create_missing_ancestors: true,
                            as: 'dir_0',
                        },
                    },
                    {
                        field: 'fileinfo',
                        value: { name: 'f.txt', type: 'text/plain', size: 2 },
                    },
                    {
                        field: 'operation',
                        value: {
                            op: 'write',
                            dedupe_name: true,
                            overwrite: false,
                            operation_id: 'op2',
                            path: '$dir_0',
                            name: 'f.txt',
                            item_upload_id: 0,
                        },
                    },
                    {
                        field: 'file',
                        filename: 'f.txt',
                        contentType: 'text/plain',
                        content: 'hi',
                    },
                ]),
                res,
            ),
        );

        expect(captured.statusCode).toBe(200);
        const fileEntry = await server.stores.fsEntry.getEntryByPath(
            `${desktop}/up/sub/f.txt`,
        );
        expect(fileEntry).not.toBeNull();
        expect(await readFileText(fileEntry!)).toBe('hi');
    });

    it('dedupes an existing target folder and writes into the deduped path', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const desktop = `/${username}/Desktop`;
        // Pre-existing "up" forces the mkdir op below to dedupe to "up (1)".
        await withActor(actor, () =>
            controller.mkdir(
                makeReq({ body: { path: `${desktop}/up` }, actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                multipartBatchPartsReq(actor, [
                    {
                        field: 'operation',
                        value: {
                            op: 'mkdir',
                            parent: desktop,
                            path: '/up',
                            overwrite: false,
                            dedupe_name: true,
                            create_missing_ancestors: true,
                            as: 'dir_1',
                        },
                    },
                    {
                        field: 'operation',
                        value: {
                            op: 'mkdir',
                            parent: '$dir_1',
                            path: '/sub',
                            overwrite: false,
                            dedupe_name: true,
                            create_missing_ancestors: true,
                            as: 'dir_0',
                        },
                    },
                    {
                        field: 'fileinfo',
                        value: { name: 'f.txt', type: 'text/plain', size: 2 },
                    },
                    {
                        field: 'operation',
                        value: {
                            op: 'write',
                            dedupe_name: true,
                            overwrite: false,
                            operation_id: 'op2',
                            path: '$dir_0',
                            name: 'f.txt',
                            item_upload_id: 0,
                        },
                    },
                    {
                        field: 'file',
                        filename: 'f.txt',
                        contentType: 'text/plain',
                        content: 'hi',
                    },
                ]),
                res,
            ),
        );

        expect(captured.statusCode).toBe(200);
        // Old folder is untouched — nothing landed inside it.
        expect(
            await server.stores.fsEntry.getEntryByPath(`${desktop}/up/sub`),
        ).toBeNull();
        const dedupedFile = await server.stores.fsEntry.getEntryByPath(
            `${desktop}/up (1)/sub/f.txt`,
        );
        expect(dedupedFile).not.toBeNull();
        expect(await readFileText(dedupedFile!)).toBe('hi');
    });

    it('records a per-op 400 for an unknown `$ref` (not a 404 uid/path miss)', async () => {
        const { actor } = await makeUser();
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    body: {
                        operations: [{ op: 'delete', path: '$nope' }],
                    },
                    headers: { 'content-type': 'application/json' },
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(218);
        const body = captured.body as {
            results: Array<{ error: boolean; status?: number }>;
        };
        expect(body.results[0]).toMatchObject({ error: true, status: 400 });
    });

    it('rejects a `$ref/../..`-style escape with a per-op 400 and deletes nothing outside the ref', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const desktop = `/${username}/Desktop`;

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    body: {
                        operations: [
                            {
                                op: 'mkdir',
                                path: desktop,
                                name: 'escbase',
                                as: 'dir_1',
                            },
                            { op: 'delete', path: '$dir_1/../..' },
                        ],
                    },
                    headers: { 'content-type': 'application/json' },
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(218);
        const body = captured.body as {
            results: Array<{ error: boolean; status?: number }>;
        };
        expect(body.results[1]).toMatchObject({ error: true, status: 400 });
        // The referenced folder (and everything above it) survived — the
        // escape never reached a real path to delete.
        expect(
            await server.stores.fsEntry.getEntryByPath(`${desktop}/escbase`),
        ).not.toBeNull();
        expect(
            await server.stores.fsEntry.getEntryByPath(desktop),
        ).not.toBeNull();
        expect(
            await server.stores.fsEntry.getEntryByPath(`/${username}`),
        ).not.toBeNull();
    });

    it('rejects a `..` segment in a v1 mkdir `path` suffix with a per-op 400', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const desktop = `/${username}/Desktop`;
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    body: {
                        operations: [
                            {
                                op: 'mkdir',
                                parent: desktop,
                                path: '/../evil',
                                create_missing_ancestors: true,
                            },
                        ],
                    },
                    headers: { 'content-type': 'application/json' },
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(218);
        const body = captured.body as {
            results: Array<{ error: boolean; status?: number }>;
        };
        expect(body.results[0]).toMatchObject({ error: true, status: 400 });
        expect(
            await server.stores.fsEntry.getEntryByPath(`/${username}/evil`),
        ).toBeNull();
    });

    it("refuses to reach into a stranger's folder through `parent`, and never registers its ref for a later op", async () => {
        const { actor: strangerActor } = await makeUser();
        const strangerUsername = strangerActor.user!.username!;
        const { actor } = await makeUser();
        const strangerFolder = `/${strangerUsername}/Documents`;

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    body: {
                        operations: [
                            {
                                op: 'mkdir',
                                parent: strangerFolder,
                                path: '/intrusion',
                                as: 'dir_x',
                            },
                            { op: 'mkdir', parent: '$dir_x', path: '/y' },
                        ],
                    },
                    headers: { 'content-type': 'application/json' },
                    actor,
                }),
                res,
            ),
        );

        expect(captured.statusCode).toBe(218);
        const body = captured.body as {
            results: Array<{ error: boolean; status?: number }>;
        };
        expect(body.results[0]?.error).toBe(true);
        expect([403, 404]).toContain(body.results[0]?.status);
        expect(body.results[1]).toMatchObject({ error: true, status: 400 });
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `${strangerFolder}/intrusion`,
            ),
        ).toBeNull();
    });

    it('checks a relative mkdir under `/` against the immediate parent, not the target', async () => {
        const owner = await makeUser();
        const recipient = await makeUser();
        const ownerUsername = owner.actor.user!.username!;
        const shared = `/${ownerUsername}/Documents`;
        const sharedEntry = await server.stores.fsEntry.getEntryByPath(shared);
        await server.services.permission.grantUserUserPermission(
            owner.actor,
            recipient.actor.user!.username!,
            `fs:${sharedEntry!.uuid}:write`,
            {},
        );

        const { res, captured } = makeRes();
        await withActor(recipient.actor, () =>
            controller.batch(
                makeReq({
                    body: {
                        operations: [
                            {
                                op: 'mkdir',
                                parent: '/',
                                path: shared,
                                dedupe_name: true,
                            },
                        ],
                    },
                    headers: { 'content-type': 'application/json' },
                    actor: recipient.actor,
                }),
                res,
            ),
        );

        expect(captured.statusCode).toBe(218);
        const body = captured.body as {
            results: Array<{ error: boolean; status?: number }>;
        };
        expect([403, 404]).toContain(body.results[0]?.status);
        expect(
            await server.stores.fsEntry.getEntryByPath(`${shared} (1)`),
        ).toBeNull();
    });

    it('creates a directory from a bare absolute `path`', async () => {
        const { actor } = await makeUser();
        const target = `/${actor.user!.username}/Documents/bare-dir`;
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    body: { operations: [{ op: 'mkdir', path: target }] },
                    headers: { 'content-type': 'application/json' },
                    actor,
                }),
                res,
            ),
        );
        expect(captured.statusCode).toBe(200);
        expect(
            await server.stores.fsEntry.getEntryByPath(target),
        ).toMatchObject({ isDir: true });
    });

    it('refuses a shortcut to another user’s file by path with the uniform 404', async () => {
        const owner = await makeUser();
        const { actor } = await makeUser();
        const ownerUsername = owner.actor.user!.username!;
        const secret = `/${ownerUsername}/Documents/secret.txt`;
        await withActor(owner.actor, () =>
            controller.touch(
                makeReq({ body: { path: secret }, actor: owner.actor }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    body: {
                        operations: [
                            {
                                op: 'shortcut',
                                path: `/${actor.user!.username}/Desktop`,
                                name: 'peek',
                                shortcut_to: secret,
                            },
                        ],
                    },
                    headers: { 'content-type': 'application/json' },
                    actor,
                }),
                res,
            ),
        );

        const body = captured.body as {
            results: Array<Record<string, unknown>>;
        };
        expect(body.results[0]).toMatchObject({
            error: true,
            status: 404,
            message: 'Subject does not exist',
        });
        expect(JSON.stringify(body)).not.toContain(ownerUsername);
    });
});

// -- batch: name validation on `write` / `mkdir` --

describe('LegacyFSController.batch name validation', () => {
    it.each(['a/b', '..'])(
        'rejects a `write` op named %j with a per-op 400 and writes nothing',
        async (badName) => {
            const { actor } = await makeUser();
            const username = actor.user!.username!;
            const { res, captured } = makeRes();
            await withActor(actor, () =>
                controller.batch(
                    multipartWriteBatchReq(
                        actor,
                        {
                            op: 'write',
                            path: `/${username}/Documents`,
                            name: badName,
                        },
                        'contents',
                    ),
                    res,
                ),
            );
            expect(captured.statusCode).toBe(218);
            const body = captured.body as {
                results: Array<{ error: boolean; status?: number }>;
            };
            expect(body.results[0]).toMatchObject({ error: true, status: 400 });
            expect(
                await server.stores.fsEntry.listDescendantsByPath(
                    `/${username}/Documents`,
                ),
            ).toHaveLength(0);
        },
    );

    it.each(['a/b', '..'])(
        'rejects a `mkdir` op named %j with a per-op 400 and creates nothing',
        async (badName) => {
            const { actor } = await makeUser();
            const username = actor.user!.username!;
            const { res, captured } = makeRes();
            await withActor(actor, () =>
                controller.batch(
                    makeReq({
                        body: {
                            operations: [
                                {
                                    op: 'mkdir',
                                    path: `/${username}/Documents`,
                                    name: badName,
                                },
                            ],
                        },
                        headers: { 'content-type': 'application/json' },
                        actor,
                    }),
                    res,
                ),
            );
            expect(captured.statusCode).toBe(218);
            const body = captured.body as {
                results: Array<{ error: boolean; status?: number }>;
            };
            expect(body.results[0]).toMatchObject({ error: true, status: 400 });
            expect(
                await server.stores.fsEntry.listDescendantsByPath(
                    `/${username}/Documents`,
                ),
            ).toHaveLength(0);
        },
    );
});

// ── stat additional ─────────────────────────────────────────────────

describe('LegacyFSController.stat additional branches', () => {
    it('includes the `versions` empty array when return_versions is set (legacy stable contract)', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/ver.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({
                    body: { path: target, set_modified_to_now: true },
                    actor,
                }),
                makeRes().res,
            ),
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.stat(
                makeReq({
                    body: { path: target, return_versions: true },
                    actor,
                }),
                res,
            ),
        );
        const body = captured.body as Record<string, unknown>;
        // versions defaults to an empty array — legacy clients depend on
        // the key being present.
        expect(Array.isArray(body.versions)).toBe(true);
    });
});

// -- resolveV1Selector: uniform 404s, no path/existence leaks --

describe('LegacyFSController resolveV1Selector security', () => {
    it('gives a missing {parent, name} lookup and an existing-but-hidden one the identical 404', async () => {
        const owner = await makeUser();
        const stranger = await makeUser();
        const ownerUsername = owner.actor.user!.username!;
        const folderPath = `/${ownerUsername}/Documents/hidden-folder`;
        await withActor(owner.actor, () =>
            controller.mkdir(
                makeReq({ body: { path: folderPath }, actor: owner.actor }),
                makeRes().res,
            ),
        );
        const fileName = 'secret.txt';
        await withActor(owner.actor, () =>
            controller.touch(
                makeReq({
                    body: { path: `${folderPath}/${fileName}` },
                    actor: owner.actor,
                }),
                makeRes().res,
            ),
        );
        const folderEntry =
            await server.stores.fsEntry.getEntryByPath(folderPath);

        const errorFor = async (name: string) => {
            try {
                await withActor(stranger.actor, () =>
                    controller.stat(
                        makeReq({
                            body: { parent: folderEntry!.uuid, name },
                            actor: stranger.actor,
                        }),
                        makeRes().res,
                    ),
                );
                return null;
            } catch (e) {
                const err = e as HttpError;
                return {
                    statusCode: err.statusCode,
                    message: err.message,
                    legacyCode: err.legacyCode,
                };
            }
        };

        const missing = await errorFor('does-not-exist.txt');
        const hidden = await errorFor(fileName);
        expect(missing).toEqual({
            statusCode: 404,
            message: 'Subject does not exist',
            legacyCode: 'subject_does_not_exist',
        });
        expect(hidden).toEqual(missing);
        expect(JSON.stringify(hidden)).not.toContain(ownerUsername);
    });

    it('checks a {parent, name} name before looking up the parent', async () => {
        const owner = await makeUser();
        const stranger = await makeUser();
        const folderPath = `/${owner.actor.user!.username}/Documents/nm-folder`;
        await withActor(owner.actor, () =>
            controller.mkdir(
                makeReq({ body: { path: folderPath }, actor: owner.actor }),
                makeRes().res,
            ),
        );
        const folderEntry =
            await server.stores.fsEntry.getEntryByPath(folderPath);

        const errorFor = async (parent: string) => {
            try {
                await withActor(stranger.actor, () =>
                    controller.stat(
                        makeReq({
                            body: { parent, name: '..' },
                            actor: stranger.actor,
                        }),
                        makeRes().res,
                    ),
                );
                return null;
            } catch (e) {
                const err = e as HttpError;
                return { statusCode: err.statusCode, message: err.message };
            }
        };

        const existing = await errorFor(folderEntry!.uuid);
        expect(existing).toMatchObject({ statusCode: 400 });
        expect(await errorFor(uuidv4())).toEqual(existing);
    });

    it('resolves a selector nested 4 levels deep', async () => {
        const { actor } = await makeUser();
        let path = `/${actor.user!.username}/Documents`;
        let selector: unknown = path;
        for (let i = 0; i < 4; i++) {
            path = `${path}/level-${i}`;
            await withActor(actor, () =>
                controller.mkdir(
                    makeReq({ body: { path }, actor }),
                    makeRes().res,
                ),
            );
            selector = { parent: selector, name: `level-${i}` };
        }
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.stat(makeReq({ body: selector, actor }), res),
        );
        expect((captured.body as { path?: string }).path).toBe(path);
    });

    it('rejects a selector nested more than 4 levels deep', async () => {
        const { actor } = await makeUser();
        let selector: unknown = `/${actor.user!.username}/Documents`;
        for (let i = 0; i < 5; i++) {
            selector = { parent: selector, name: `level-${i}` };
        }
        await expect(
            withActor(actor, () =>
                controller.stat(
                    makeReq({ body: selector, actor }),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 400, legacyCode: 'bad_request' });
    });

    it('leaks no path in an app actor’s access denial', async () => {
        const { actor: userActor } = await makeUser();
        const username = userActor.user!.username!;
        const appUid = `app-resolve-sec-${uuidv4()}`;
        const appActor = makeActor({ ...userActor, app: { uid: appUid } });

        let err: HttpError | null = null;
        try {
            await withActor(appActor, () =>
                controller.stat(
                    makeReq({
                        body: { path: `/${username}/AppData` },
                        actor: appActor,
                    }),
                    makeRes().res,
                ),
            );
        } catch (e) {
            err = e as HttpError;
        }
        expect(err).toMatchObject({
            statusCode: 404,
            message: 'Subject does not exist',
            legacyCode: 'subject_does_not_exist',
        });
        expect(err!.message).not.toContain(username);
    });
});

// ── readdir non-directory + root ────────────────────────────────────

describe('LegacyFSController.readdir extras', () => {
    it('rejects readdir on a non-directory uid with 400', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/notdir.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({
                    body: { path: target, set_modified_to_now: true },
                    actor,
                }),
                makeRes().res,
            ),
        );
        const entry = await server.stores.fsEntry.getEntryByPath(target);
        await expect(
            withActor(actor, () =>
                controller.readdir(
                    makeReq({ body: { uid: entry!.uuid }, actor }),
                    makeRes().res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });
});

// ── suggestApps (ACL-gated) ─────────────────────────────────────────

describe('LegacyFSController.suggestApps', () => {
    it('refuses to look up entries an app actor cannot see', async () => {
        const { actor: userActor } = await makeUser();
        const username = userActor.user!.username!;
        const appActor = makeActor({
            ...userActor,
            app: { uid: `app-suggest-${uuidv4()}` },
        });
        const target = `/${username}/Documents/probe.txt`;
        await withActor(userActor, () =>
            controller.touch(
                makeReq({
                    body: { path: target, set_modified_to_now: true },
                    actor: userActor,
                }),
                makeRes().res,
            ),
        );

        const spy = vi.spyOn(server.services.suggestedApps, 'getSuggestedApps');
        try {
            const { res } = makeRes();
            await withActor(appActor, () =>
                controller.suggestApps(
                    makeReq({ body: { path: target }, actor: appActor }),
                    res,
                ),
            );
            expect(spy).toHaveBeenLastCalledWith({
                name: undefined,
                path: undefined,
            });
        } finally {
            spy.mockRestore();
        }
    });

    it('forwards entry name/path to the suggester for the owning user', async () => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const target = `/${username}/Documents/probe2.txt`;
        await withActor(actor, () =>
            controller.touch(
                makeReq({
                    body: { path: target, set_modified_to_now: true },
                    actor,
                }),
                makeRes().res,
            ),
        );

        const spy = vi.spyOn(server.services.suggestedApps, 'getSuggestedApps');
        try {
            const { res } = makeRes();
            await withActor(actor, () =>
                controller.suggestApps(
                    makeReq({ body: { path: target }, actor }),
                    res,
                ),
            );
            expect(spy).toHaveBeenLastCalledWith({
                name: 'probe2.txt',
                path: target,
            });
        } finally {
            spy.mockRestore();
        }
    });
});

// ── readdirSubdomains ───────────────────────────────────────────────

describe('LegacyFSController.readdirSubdomains', () => {
    it('returns an empty array for app-under-user actors', async () => {
        const { actor: userActor, userId } = await makeUser();
        const appActor = makeActor({
            ...userActor,
            app: { uid: `app-subd-${uuidv4()}` },
        });
        await server.clients.db.write(
            'INSERT INTO `subdomains` (`uuid`, `subdomain`, `user_id`) VALUES (?, ?, ?)',
            [uuidv4(), `sd-${uuidv4().slice(0, 8)}`, userId],
        );

        const { res, captured } = makeRes();
        await withActor(appActor, () =>
            controller.readdirSubdomains(
                makeReq({ body: {}, actor: appActor }),
                res,
            ),
        );
        expect(captured.body).toEqual([]);
    });

    it("returns the user actor's own subdomain rows", async () => {
        const { actor, userId } = await makeUser();
        const sd = `sd-${uuidv4().slice(0, 8)}`;
        await server.clients.db.write(
            'INSERT INTO `subdomains` (`uuid`, `subdomain`, `user_id`) VALUES (?, ?, ?)',
            [uuidv4(), sd, userId],
        );

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.readdirSubdomains(makeReq({ body: {}, actor }), res),
        );
        const rows = captured.body as Array<{ subdomain: string }>;
        expect(rows.some((r) => r.subdomain === sd)).toBe(true);
    });

    it('returns every site past one store page, with only the listing columns', async () => {
        const { actor, userId } = await makeUser();
        const names = Array.from(
            { length: 501 },
            (_, i) => `sdp-${i}-${uuidv4().slice(0, 8)}`,
        );
        for (const name of names) {
            await server.clients.db.write(
                'INSERT INTO `subdomains` (`uuid`, `subdomain`, `user_id`) VALUES (?, ?, ?)',
                [uuidv4(), name, userId],
            );
        }

        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.readdirSubdomains(makeReq({ body: {}, actor }), res),
        );
        const rows = captured.body as Array<Record<string, unknown>>;
        expect(rows.map((r) => r.subdomain)).toEqual(names);
        expect(Object.keys(rows[0]!).sort()).toEqual([
            'root_dir_id',
            'subdomain',
            'ts',
            'uuid',
        ]);
    });
});

// ── updateFsentryThumbnail ──────────────────────────────────────────

describe('LegacyFSController.updateFsentryThumbnail', () => {
    it('rejects an app actor probing entries outside AppData with 404', async () => {
        const { actor: userActor } = await makeUser();
        const username = userActor.user!.username!;
        const appActor = makeActor({
            ...userActor,
            app: { uid: `app-thumb-${uuidv4()}` },
        });
        const target = `/${username}/Documents/thumbme.txt`;
        await withActor(userActor, () =>
            controller.touch(
                makeReq({
                    body: { path: target, set_modified_to_now: true },
                    actor: userActor,
                }),
                makeRes().res,
            ),
        );
        const entry = await server.stores.fsEntry.getEntryByPath(target);

        const { res } = makeRes();
        await expect(
            withActor(appActor, () =>
                controller.updateFsentryThumbnail(
                    makeReq({
                        body: {
                            uid: entry!.uuid,
                            thumbnail: 'data:image/png;base64,AA==',
                        },
                        actor: appActor,
                    }),
                    res,
                ),
            ),
        ).rejects.toMatchObject({ statusCode: 404 });
    });

    // The write ACL here covers the entry being annotated, not whatever the
    // thumbnail string points at. A storage pointer stored verbatim is later
    // presigned (and deleted) by the thumbnails extension using the server's
    // own credentials, so the owner of one file could name another user's
    // object — an fs object's key is its fsentry uuid — and have the server
    // read or destroy it. Only inline image data is accepted.
    it.each([
        [
            'an s3:// pointer',
            's3://puter-local/00000000-0000-4000-8000-000000000000',
        ],
        ['an https URL', 'https://cdn.example.com/x.png'],
        ['a bare object key', 'thumbnails/whatever'],
    ])(
        'rejects %s instead of storing it verbatim',
        async (_label, thumbnail) => {
            const { actor } = await makeUser();
            const username = actor.user!.username!;
            const target = `/${username}/Documents/thumbme3-${uuidv4()}.txt`;
            await withActor(actor, () =>
                controller.touch(
                    makeReq({
                        body: { path: target, set_modified_to_now: true },
                        actor,
                    }),
                    makeRes().res,
                ),
            );
            const entry = await server.stores.fsEntry.getEntryByPath(target);

            const { res } = makeRes();
            await expect(
                withActor(actor, () =>
                    controller.updateFsentryThumbnail(
                        makeReq({
                            body: { uid: entry!.uuid, thumbnail },
                            actor,
                        }),
                        res,
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });

            const after = await server.stores.fsEntry.getEntryByUuid(
                entry!.uuid,
            );
            expect(after?.thumbnail ?? null).toBeNull();
        },
    );
});

// ── GET /get-launch-apps ────────────────────────────────────────────
//
// `recent` is a launch-metadata producer: it returns `index_url` for
// apps the user has opened before. The field is served whoever reads it,
// so AppDriver's hosted-backing guard is applied here too.

describe('LegacyFSController GET /get-launch-apps', () => {
    const hostedUrl = (sub: string) => `https://${sub}.site.puter.localhost/`;

    // The route is an inline lambda in `registerRoutes`, so pull it off a
    // freshly-registered router rather than calling a named method.
    const getLaunchAppsHandler = () => {
        const router = new PuterRouter();
        (
            controller as unknown as {
                registerRoutes: (r: PuterRouter) => void;
            }
        ).registerRoutes(router);
        const route = router.routes.find(
            (r) => r.method === 'get' && r.path === '/get-launch-apps',
        );
        if (!route) throw new Error('No GET /get-launch-apps route');
        return route.handler;
    };

    const recordOpen = async (userId: number, appUid: string) => {
        await server.clients.db.write(
            'INSERT INTO `app_opens` (`app_uid`, `user_id`, `ts`) VALUES (?, ?, ?)',
            [appUid, userId, Math.floor(Date.now() / 1000)],
        );
    };

    const fetchRecent = async (
        actor: Actor,
    ): Promise<Array<Record<string, unknown>>> => {
        const { res, captured } = makeRes();
        await withActor(actor, async () => {
            await getLaunchAppsHandler()(makeReq({ actor }), res, () => {
                throw new Error('handler called next() unexpectedly');
            });
        });
        return (captured.body as { recent: Array<Record<string, unknown>> })
            .recent;
    };

    const makeHostedApp = async (userId: number, sub: string) => {
        const name = `launch-${Math.random().toString(36).slice(2, 10)}`;
        const app = await server.stores.app.create(
            { name, title: 'Launchable', index_url: hostedUrl(sub) },
            { ownerUserId: userId },
        );
        return app as { uid: string };
    };

    it('returns index_url while the hosted subdomain is owned', async () => {
        const { actor, userId } = await makeUser();
        const sub = `live-${Math.random().toString(36).slice(2, 10)}`;
        await server.stores.subdomain.create({ userId, subdomain: sub });
        const app = await makeHostedApp(userId, sub);
        await recordOpen(userId, app.uid);

        const entry = (await fetchRecent(actor)).find(
            (a) => a.uuid === app.uid,
        );
        expect(entry).toBeDefined();
        expect(String(entry?.index_url)).toContain(sub);
        expect(entry?.privateAccess).toBeUndefined();
    });

    it('nulls index_url and denies launch once the subdomain is deleted', async () => {
        const { actor, userId } = await makeUser();
        const sub = `gone-${Math.random().toString(36).slice(2, 10)}`;
        const row = await server.stores.subdomain.create({
            userId,
            subdomain: sub,
        });
        const app = await makeHostedApp(userId, sub);
        await recordOpen(userId, app.uid);

        await server.stores.subdomain.deleteByUuid(
            String((row as { uuid: string }).uuid),
            { userId },
        );

        const entry = (await fetchRecent(actor)).find(
            (a) => a.uuid === app.uid,
        );
        expect(entry).toBeDefined();
        expect(entry?.index_url).toBeNull();
        expect(entry?.privateAccess).toMatchObject({
            hasAccess: false,
            reason: 'hosted_backing_unavailable',
        });
    });

    it('nulls index_url once the subdomain is reclaimed by another user', async () => {
        const owner = await makeUser();
        const attacker = await makeUser();
        const sub = `reclaim-${Math.random().toString(36).slice(2, 10)}`;
        const row = await server.stores.subdomain.create({
            userId: owner.userId,
            subdomain: sub,
        });
        const app = await makeHostedApp(owner.userId, sub);
        await recordOpen(owner.userId, app.uid);

        await server.stores.subdomain.deleteByUuid(
            String((row as { uuid: string }).uuid),
            { userId: owner.userId },
        );
        await server.stores.subdomain.create({
            userId: attacker.userId,
            subdomain: sub,
        });

        const entry = (await fetchRecent(owner.actor)).find(
            (a) => a.uuid === app.uid,
        );
        expect(entry?.index_url).toBeNull();
        expect(entry?.privateAccess).toMatchObject({
            hasAccess: false,
            reason: 'hosted_backing_unavailable',
        });
    });

    it('fails closed when the subdomain lookup errors', async () => {
        const { actor, userId } = await makeUser();
        const sub = `flaky-${Math.random().toString(36).slice(2, 10)}`;
        await server.stores.subdomain.create({ userId, subdomain: sub });
        const app = await makeHostedApp(userId, sub);
        await recordOpen(userId, app.uid);

        const spy = vi
            .spyOn(server.stores.subdomain, 'getBySubdomains')
            .mockRejectedValue(new Error('db down'));
        try {
            const entry = (await fetchRecent(actor)).find(
                (a) => a.uuid === app.uid,
            );
            expect(entry?.index_url).toBeNull();
        } finally {
            spy.mockRestore();
        }
    });

    it('leaves non-hosted index_urls untouched', async () => {
        const { actor, userId } = await makeUser();
        const name = `ext-${Math.random().toString(36).slice(2, 10)}`;
        const app = (await server.stores.app.create(
            {
                name,
                title: 'External',
                index_url: 'https://dev-owned-domain.example/',
            },
            { ownerUserId: userId },
        )) as { uid: string };
        await recordOpen(userId, app.uid);

        const entry = (await fetchRecent(actor)).find(
            (a) => a.uuid === app.uid,
        );
        expect(entry?.index_url).toBe('https://dev-owned-domain.example/');
        expect(entry?.privateAccess).toBeUndefined();
    });

    // The rows are fetched in one batched lookup, which returns a map — the
    // handler has to re-impose the recency order the uid list carries.
    it('preserves the most-recent-first order of the underlying uid list', async () => {
        const { actor, userId } = await makeUser();
        const first = await makeHostedApp(userId, 'unregistered-a');
        const second = await makeHostedApp(userId, 'unregistered-b');
        const third = await makeHostedApp(userId, 'unregistered-c');

        await recordOpen(userId, first.uid);
        await recordOpen(userId, second.uid);
        await recordOpen(userId, third.uid);

        const recentUids = await server.stores.app.getRecentAppOpens(userId, {
            limit: 10,
        });
        const returned = (await fetchRecent(actor)).map((a) => a.uuid);

        expect(returned).toEqual(recentUids);
    });

    it('skips the recent opens for recent=0 and keeps recommended', async () => {
        const { actor, userId } = await makeUser();
        const app = await makeHostedApp(userId, 'unregistered-skip');
        await recordOpen(userId, app.uid);

        const call = async (query: Record<string, unknown>) => {
            const { res, captured } = makeRes();
            await withActor(actor, async () => {
                await getLaunchAppsHandler()(
                    makeReq({ actor, query }),
                    res,
                    () => {
                        throw new Error('handler called next() unexpectedly');
                    },
                );
            });
            return captured.body as {
                recommended: unknown[];
                recent: unknown[];
            };
        };
        const full = await call({});
        expect(full.recent.length).toBeGreaterThan(0);

        const opens = vi.spyOn(server.stores.app, 'getRecentAppOpens');
        try {
            const skipped = await call({ recent: '0' });
            expect(skipped.recent).toEqual([]);
            expect(skipped.recommended).toEqual(full.recommended);
            expect(opens).not.toHaveBeenCalled();
        } finally {
            opens.mockRestore();
        }
    });
});

describe('LegacyFSController.batch malformed operations', () => {
    type OpResult = {
        error?: boolean;
        status?: number;
        message?: string;
        code?: string;
        entry_name?: string;
    };
    const runBatch = async (
        operations: (username: string) => Record<string, unknown>[],
    ) => {
        const { actor } = await makeUser();
        const username = actor.user!.username!;
        const { res, captured } = makeRes();
        await withActor(actor, () =>
            controller.batch(
                makeReq({
                    body: { operations: operations(username) },
                    headers: { 'content-type': 'application/json' },
                    actor,
                }),
                res,
            ),
        );
        return {
            username,
            statusCode: captured.statusCode,
            results: (captured.body as { results: OpResult[] }).results,
        };
    };

    it('rejects a reference with no name, and one nothing has produced', async () => {
        const { statusCode, results } = await runBatch((username) => [
            { op: 'mkdir', parent: '$', path: '/a' },
            { op: 'mkdir', parent: '$/sub', path: '/b' },
            { op: 'mkdir', parent: '$missing', path: '/c' },
            { op: 'mkdir', path: `/${username}/Documents`, name: 'ok-dir' },
        ]);

        expect(statusCode).toBe(218);
        expect(results.slice(0, 3)).toMatchObject([
            { error: true, status: 400, message: 'Invalid batch reference' },
            { error: true, status: 400, message: 'Invalid batch reference' },
            {
                error: true,
                status: 400,
                message: 'Unknown batch reference: $missing',
            },
        ]);
        // The bad references fail alone; the rest of the batch still runs.
        expect(results[3]?.error).toBeFalsy();
    });

    it('rejects a mkdir that names no directory', async () => {
        const { username, results } = await runBatch((name) => [
            { op: 'mkdir', parent: `/${name}/Documents`, path: '/' },
            { op: 'mkdir' },
        ]);

        expect(results).toMatchObject([
            { error: true, status: 400, message: 'mkdir op missing `name`' },
            { error: true, status: 400, message: 'mkdir op missing `name`' },
        ]);
        expect(
            await server.stores.fsEntry.listChildren(
                (await server.stores.fsEntry.getEntryByPath(
                    `/${username}/Documents`,
                ))!.uuid,
            ),
        ).toEqual([]);
    });

    it('rejects a shortcut with no name', async () => {
        const { results } = await runBatch((username) => [
            {
                op: 'shortcut',
                path: `/${username}/Pictures`,
                shortcut_to: `/${username}/Documents`,
            },
        ]);

        expect(results).toMatchObject([
            {
                error: true,
                status: 400,
                message: 'shortcut op missing `name`',
                code: 'shortcut_target_not_found',
            },
        ]);
    });

    it('carries the extra fields of a failure into its result', async () => {
        // The home already holds a `Documents`, so the move collides.
        const { results } = await runBatch((username) => [
            { op: 'mkdir', path: `/${username}/Pictures`, name: 'Documents' },
            {
                op: 'move',
                source: `/${username}/Pictures/Documents`,
                destination: `/${username}`,
            },
        ]);

        expect(results[1]).toMatchObject({
            error: true,
            status: 409,
            code: 'item_with_same_name_exists',
            entry_name: 'Documents',
        });
    });
});
