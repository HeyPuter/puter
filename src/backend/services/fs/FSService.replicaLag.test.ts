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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpError } from '../../core/http/HttpError.js';
import type { PuterServer } from '../../server.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { lagReadReplica, setupTestServer } from '../../testUtil.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import type { FSService } from './FSService.js';

let server: PuterServer;
let fs: FSService;
let userId: number;
let home: string;

const createUser = async (freeStorage: number) => {
    const username = `fsrl-${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: freeStorage,
        requires_email_confirmation: false,
    });
    await generateDefaultFsentries(
        server.clients.db,
        server.stores.user,
        created,
    );
    return { id: created.id, home: `/${username}` };
};

beforeAll(async () => {
    server = await setupTestServer({ is_storage_limited: true } as never);
    fs = server.services.fs as unknown as FSService;
    ({ id: userId, home } = await createUser(100 * 1024 * 1024));
});

afterAll(async () => {
    await server?.shutdown();
});

const writeFile = async (
    path: string,
    content: string,
    { overwrite = false, owner = userId } = {},
) =>
    (
        await fs.write(owner, {
            fileMetadata: {
                path,
                size: Buffer.byteLength(content),
                contentType: 'text/plain',
                overwrite,
            },
            fileContent: content,
        })
    ).fsEntry;

const newFolder = (owner = { id: userId, home }) =>
    fs.mkdir(owner.id, { path: `${owner.home}/${uuidv4()}` });

const primaryRow = (entry: FSEntry) =>
    server.stores.fsEntry.getEntryByUuidFromPrimary(entry.uuid);

const pathOf = async (entry: FSEntry) =>
    (await primaryRow(entry))?.path ?? null;

const contentOf = async (entry: FSEntry) => {
    const row = await primaryRow(entry);
    if (!row) return null;
    const { body } = await fs.readContent(row);
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString();
};

const contentAt = async (path: string) => {
    const entry = await server.stores.fsEntry.getEntryByPath(path, {
        skipCache: true,
    });
    return entry ? contentOf(entry) : null;
};

const whileReplicaLags = async <T>(act: () => Promise<T>): Promise<T> => {
    const replica = await lagReadReplica(server, /\bfsentries\b/u, {
        mode: 'frozen',
    });
    try {
        return await act();
    } finally {
        replica.catchUp();
    }
};

const replacedOrConflict = async (act: () => Promise<unknown>) => {
    try {
        await act();
        return 'replaced';
    } catch (error) {
        if (error instanceof HttpError && error.statusCode === 409) {
            return 'conflict';
        }
        throw error;
    }
};

describe('FSService replace while a read replica lags behind a rename', () => {
    it('a move with overwrite onto the old path keeps the renamed file', async () => {
        const folder = await newFolder();
        const renamed = await writeFile(`${folder.path}/a.txt`, 'OLD');
        const source = await writeFile(`${folder.path}/src.txt`, 'NEW');

        await whileReplicaLags(async () => {
            await fs.rename(userId, renamed, 'b.txt');
            await fs.move(userId, {
                source,
                destinationParent: folder,
                newName: 'a.txt',
                overwrite: true,
            });
        });

        expect(await pathOf(renamed)).toBe(`${folder.path}/b.txt`);
        expect(await contentOf(renamed)).toBe('OLD');
        expect(await pathOf(source)).toBe(`${folder.path}/a.txt`);
        expect(await contentOf(source)).toBe('NEW');
    });

    it('a folder move with overwrite onto the old path keeps the renamed folder and its child', async () => {
        const folder = await newFolder();
        const renamed = await fs.mkdir(userId, { path: `${folder.path}/d` });
        const child = await writeFile(`${folder.path}/d/child.txt`, 'OLD');
        const staging = await fs.mkdir(userId, {
            path: `${folder.path}/staging`,
        });
        const incoming = await writeFile(`${folder.path}/staging/x.txt`, 'X');

        await whileReplicaLags(async () => {
            await fs.rename(userId, renamed, 'd-old');
            await fs.move(userId, {
                source: staging,
                destinationParent: folder,
                newName: 'd',
                overwrite: true,
            });
        });

        expect(await pathOf(renamed)).toBe(`${folder.path}/d-old`);
        expect(await pathOf(child)).toBe(`${folder.path}/d-old/child.txt`);
        expect(await contentOf(child)).toBe('OLD');
        expect(await pathOf(incoming)).toBe(`${folder.path}/d/x.txt`);
    });

    it('a copy with overwrite onto the old path keeps the renamed file', async () => {
        const folder = await newFolder();
        const renamed = await writeFile(`${folder.path}/a.txt`, 'OLD');
        const source = await writeFile(`${folder.path}/src.txt`, 'NEW');

        const result = await whileReplicaLags(async () => {
            await fs.rename(userId, renamed, 'b.txt');
            return replacedOrConflict(() =>
                fs.copy(userId, {
                    source,
                    destinationParent: folder,
                    newName: 'a.txt',
                    overwrite: true,
                }),
            );
        });

        expect(['replaced', 'conflict']).toContain(result);
        expect(await pathOf(renamed)).toBe(`${folder.path}/b.txt`);
        expect(await contentOf(renamed)).toBe('OLD');
        expect(await contentAt(`${folder.path}/a.txt`)).toBe(
            result === 'replaced' ? 'NEW' : null,
        );
    });

    it('a write with overwrite to the old path keeps the renamed file', async () => {
        const folder = await newFolder();
        const renamed = await writeFile(`${folder.path}/a.txt`, 'OLD');

        const result = await whileReplicaLags(async () => {
            await fs.rename(userId, renamed, 'b.txt');
            return replacedOrConflict(() =>
                writeFile(`${folder.path}/a.txt`, 'NEW', { overwrite: true }),
            );
        });

        expect(['replaced', 'conflict']).toContain(result);
        expect(await pathOf(renamed)).toBe(`${folder.path}/b.txt`);
        expect(await contentOf(renamed)).toBe('OLD');
        expect(await contentAt(`${folder.path}/a.txt`)).toBe(
            result === 'replaced' ? 'NEW' : null,
        );
    });

    it('a mkdir with overwrite at the old path keeps the renamed file', async () => {
        const folder = await newFolder();
        const renamed = await writeFile(`${folder.path}/a.txt`, 'OLD');

        const created = await whileReplicaLags(async () => {
            await fs.rename(userId, renamed, 'b.txt');
            return fs.mkdir(userId, {
                path: `${folder.path}/a.txt`,
                overwrite: true,
            });
        });

        expect(await pathOf(renamed)).toBe(`${folder.path}/b.txt`);
        expect(await contentOf(renamed)).toBe('OLD');
        expect(await pathOf(created)).toBe(`${folder.path}/a.txt`);
        expect(created.isDir).toBe(true);
    });

    it('a move with overwrite after a refused move and a caught-up replica keeps the renamed file', async () => {
        const folder = await newFolder();
        const renamed = await writeFile(`${folder.path}/a.txt`, 'OLD');
        const source = await writeFile(`${folder.path}/src.txt`, 'NEW');
        const moveOnto = (overwrite: boolean) =>
            replacedOrConflict(async () =>
                fs.move(userId, {
                    source: (await primaryRow(source))!,
                    destinationParent: folder,
                    newName: 'a.txt',
                    overwrite,
                    dedupeName: false,
                }),
            );

        await whileReplicaLags(async () => {
            await fs.rename(userId, renamed, 'b.txt');
            await moveOnto(false);
        });
        await moveOnto(true);

        expect(await pathOf(renamed)).toBe(`${folder.path}/b.txt`);
        expect(await contentOf(renamed)).toBe('OLD');
        expect(await pathOf(source)).toBe(`${folder.path}/a.txt`);
        expect(await contentOf(source)).toBe('NEW');
    });

    it('a copy over the old path is not credited the renamed file it leaves in place', async () => {
        const owner = await createUser(80);
        const folder = await newFolder(owner);
        const byOwner = { owner: owner.id };
        const renamed = await writeFile(
            `${folder.path}/a.txt`,
            'x'.repeat(40),
            byOwner,
        );
        const source = await writeFile(
            `${folder.path}/src.txt`,
            'y'.repeat(30),
            byOwner,
        );

        const copy = whileReplicaLags(async () => {
            await fs.rename(owner.id, renamed, 'b.txt');
            return fs.copy(owner.id, {
                source,
                destinationParent: folder,
                newName: 'a.txt',
                overwrite: true,
            });
        });

        await expect(copy).rejects.toMatchObject({ statusCode: 413 });
        expect(await pathOf(renamed)).toBe(`${folder.path}/b.txt`);
        expect(await contentOf(renamed)).toBe('x'.repeat(40));
    });

    it.each(['move', 'copy'] as const)(
        'a %s with overwrite onto the old spelling of the renamed folder holding the source is refused',
        async (operation) => {
            const folder = await newFolder();
            const renamed = await fs.mkdir(userId, {
                path: `${folder.path}/d`,
            });
            const source = await writeFile(`${folder.path}/d/x.txt`, 'X');
            const sibling = await writeFile(
                `${folder.path}/d/sibling.txt`,
                'SIB',
            );

            const replace = whileReplicaLags(async () => {
                await fs.rename(userId, renamed, 'D');
                const input = {
                    source: (await primaryRow(source))!,
                    destinationParent: folder,
                    newName: 'd',
                    overwrite: true,
                };
                return operation === 'move'
                    ? fs.move(userId, input)
                    : fs.copy(userId, input);
            });

            await expect(replace).rejects.toMatchObject({ statusCode: 400 });
            expect(await pathOf(renamed)).toBe(`${folder.path}/D`);
            expect(await pathOf(source)).toBe(`${folder.path}/D/x.txt`);
            expect(await contentOf(sibling)).toBe('SIB');
        },
    );

    it('a move with overwrite still replaces an occupant that has not moved', async () => {
        const folder = await newFolder();
        const occupant = await writeFile(`${folder.path}/a.txt`, 'OLD');
        const source = await writeFile(`${folder.path}/src.txt`, 'NEW');

        await whileReplicaLags(() =>
            fs.move(userId, {
                source,
                destinationParent: folder,
                newName: 'a.txt',
                overwrite: true,
            }),
        );

        expect(await pathOf(occupant)).toBeNull();
        expect(await pathOf(source)).toBe(`${folder.path}/a.txt`);
        expect(await contentOf(source)).toBe('NEW');
    });

    it('a write with overwrite still replaces an occupant that has not moved', async () => {
        const folder = await newFolder();
        const occupant = await writeFile(`${folder.path}/a.txt`, 'OLD');

        await whileReplicaLags(() =>
            writeFile(`${folder.path}/a.txt`, 'NEW', { overwrite: true }),
        );

        expect(await pathOf(occupant)).toBe(`${folder.path}/a.txt`);
        expect(await contentOf(occupant)).toBe('NEW');
    });
});

describe('FSService remove while a read replica lags', () => {
    const deleteAt = async (path: string) => {
        const entry = await server.stores.fsEntry.getEntryByPath(path);
        await fs.remove(userId, { entry: entry!, recursive: true });
    };

    it('a delete of the old path keeps the renamed file', async () => {
        const folder = await newFolder();
        const renamed = await writeFile(`${folder.path}/a.txt`, 'OLD');

        const remove = whileReplicaLags(async () => {
            await fs.rename(userId, renamed, 'b.txt');
            await deleteAt(`${folder.path}/a.txt`);
        });

        await expect(remove).rejects.toMatchObject({ statusCode: 409 });
        expect(await pathOf(renamed)).toBe(`${folder.path}/b.txt`);
        expect(await contentOf(renamed)).toBe('OLD');
    });

    it('a delete by path still removes a file that has not moved', async () => {
        const folder = await newFolder();
        const file = await writeFile(`${folder.path}/a.txt`, 'OLD');

        await whileReplicaLags(() => deleteAt(`${folder.path}/a.txt`));

        expect(await pathOf(file)).toBeNull();
    });

    it('a second delete of the same path still succeeds', async () => {
        const folder = await newFolder();
        const file = await writeFile(`${folder.path}/a.txt`, 'OLD');

        await whileReplicaLags(async () => {
            await deleteAt(`${folder.path}/a.txt`);
            await deleteAt(`${folder.path}/a.txt`);
        });

        expect(await pathOf(file)).toBeNull();
    });

    it('a recursive delete keeps a child moved out of the folder', async () => {
        const folder = await newFolder();
        const removed = await fs.mkdir(userId, { path: `${folder.path}/d` });
        const movedOut = await writeFile(`${folder.path}/d/keep.txt`, 'KEEP');
        const stayed = await writeFile(`${folder.path}/d/other.txt`, 'GONE');

        await whileReplicaLags(async () => {
            await fs.move(userId, {
                source: movedOut,
                destinationParent: folder,
            });
            await fs.remove(userId, { entry: removed, recursive: true });
        });

        expect(await pathOf(removed)).toBeNull();
        expect(await pathOf(stayed)).toBeNull();
        expect(await pathOf(movedOut)).toBe(`${folder.path}/keep.txt`);
        expect(await contentOf(movedOut)).toBe('KEEP');
    });

    it('a folder move with overwrite keeps a child moved out of the replaced folder', async () => {
        const folder = await newFolder();
        const replaced = await fs.mkdir(userId, { path: `${folder.path}/d` });
        const movedOut = await writeFile(`${folder.path}/d/keep.txt`, 'KEEP');
        const stayed = await writeFile(`${folder.path}/d/other.txt`, 'GONE');
        const staging = await fs.mkdir(userId, {
            path: `${folder.path}/staging`,
        });

        await whileReplicaLags(async () => {
            await fs.move(userId, {
                source: movedOut,
                destinationParent: folder,
            });
            await fs.move(userId, {
                source: staging,
                destinationParent: folder,
                newName: 'd',
                overwrite: true,
            });
        });

        expect(await pathOf(replaced)).toBeNull();
        expect(await pathOf(stayed)).toBeNull();
        expect(await pathOf(staging)).toBe(`${folder.path}/d`);
        expect(await pathOf(movedOut)).toBe(`${folder.path}/keep.txt`);
        expect(await contentOf(movedOut)).toBe('KEEP');
    });
});
