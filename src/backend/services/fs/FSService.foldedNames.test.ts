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

import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeActor, type Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import { HttpError } from '../../core/http/HttpError.js';
import type { PuterServer } from '../../server.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { setupTestServer } from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import type { FSService } from './FSService.js';
import { resolveNode } from './resolveNode.js';

// On MySQL, `fsentries.name` and `path` compare under collations that fold
// case, accents and every supplementary-plane character (most emoji) together,
// so a lookup can return a differently named sibling. SQLite compares bytes;
// there the same comparisons are routed through a function that folds the
// same way. With PUTER_TEST_MYSQL_PORT set the suite also runs on MySQL 8.4.

const mysqlFold = (value: unknown): unknown =>
    typeof value === 'string'
        ? value
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .replace(/[\u{10000}-\u{10FFFF}]/gu, '\uFFFD')
              .toUpperCase()
              .toLowerCase()
        : value;

const foldComparisons = (sql: string): string =>
    sql
        .replace(
            /\b(WHERE|AND) path = \?/g,
            '$1 mysql_fold(path) = mysql_fold(?)',
        )
        .replace(/\bpath <> \?/g, 'mysql_fold(path) <> mysql_fold(?)')
        .replace(
            /\bpath IN \(([?, ]+)\)/g,
            (_match, list: string) =>
                `mysql_fold(path) IN (${list.replace(/\?/g, 'mysql_fold(?)')})`,
        )
        .replace(
            /\bf\.name = s\.name\b/g,
            'mysql_fold(f.name) = mysql_fold(s.name)',
        );

const emulateMysqlCollation = (server: PuterServer): void => {
    const client = server.clients.db as unknown as Record<string, unknown> & {
        db: {
            function: (
                name: string,
                options: { deterministic: boolean },
                fn: (value: unknown) => unknown,
            ) => void;
            exec: (sql: string) => void;
        };
    };
    client.db.function('mysql_fold', { deterministic: true }, mysqlFold);
    // MySQL's `parent_id_filename` unique key.
    client.db.exec(
        'CREATE UNIQUE INDEX folded_parent_name ON fsentries (parent_id, mysql_fold(name))',
    );
    for (const method of ['read', 'pread', 'tryHardRead', 'write']) {
        const original = (
            client[method] as (sql: string, params?: unknown[]) => unknown
        ).bind(client);
        client[method] = (sql: string, params?: unknown[]) =>
            original(foldComparisons(sql), params);
    }
};

const MYSQL_PORT = process.env.PUTER_TEST_MYSQL_PORT;
const MYSQL = {
    host: '127.0.0.1',
    port: Number(MYSQL_PORT ?? 3307),
    user: 'root',
    password: 'puter',
};
const MYSQL_MIGRATIONS = fileURLToPath(
    new URL('../../clients/database/migrations/mysql', import.meta.url),
);

interface Engine {
    label: string;
    skip: boolean;
    boot: () => Promise<{ server: PuterServer; teardown: () => Promise<void> }>;
}

const engines: Engine[] = [
    {
        label: 'SQLite, MySQL collation emulated',
        skip: false,
        boot: async () => {
            const server = await setupTestServer();
            emulateMysqlCollation(server);
            return { server, teardown: () => server.shutdown() };
        },
    },
    {
        label: 'MySQL',
        skip: !MYSQL_PORT,
        boot: async () => {
            const database = `t_folded_${Date.now().toString(36)}`;
            const admin = await mysql.createConnection(MYSQL);
            await admin.query(`CREATE DATABASE \`${database}\``);
            await admin.end();
            const server = await setupTestServer({
                database: {
                    engine: 'mysql',
                    ...MYSQL,
                    database,
                    migrationPaths: [MYSQL_MIGRATIONS],
                },
            } as unknown as IConfig);
            const [row] = (await server.clients.db.read(
                'SELECT VERSION() AS version',
            )) as Array<{ version: string }>;
            expect(row?.version.startsWith('8.4')).toBe(true);
            return {
                server,
                teardown: async () => {
                    await server.shutdown();
                    const cleanup = await mysql.createConnection(MYSQL);
                    await cleanup.query(
                        `DROP DATABASE IF EXISTS \`${database}\``,
                    );
                    await cleanup.end();
                },
            };
        },
    },
];

describe.each(engines.filter((engine) => !engine.skip))(
    'names the database folds together ($label)',
    ({ boot, label }) => {
        let server: PuterServer;
        let fs: FSService;
        let teardown: () => Promise<void>;
        let userId: number;
        let home: string;
        let actor: Actor;

        beforeAll(async () => {
            ({ server, teardown } = await boot());
            fs = server.services.fs as unknown as FSService;
            const username = `fold${Math.random().toString(36).slice(2, 8)}`;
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
            userId = user.id;
            home = `/${user.username}`;
            actor = makeActor({
                user: {
                    id: user.id,
                    uuid: user.uuid,
                    username: user.username,
                    email: user.email ?? null,
                    email_confirmed: true,
                } as Actor['user'],
            });
        }, 240_000);

        afterAll(async () => {
            await teardown?.();
        });

        let dirCount = 0;
        const freshDir = async (): Promise<string> => {
            const dir = `${home}/Documents/d${++dirCount}`;
            await fs.mkdir(userId, { path: dir });
            return dir;
        };

        const write = async (
            path: string,
            content: string,
            extra: Record<string, unknown> = {},
        ): Promise<FSEntry> =>
            (
                await fs.write(userId, {
                    fileMetadata: {
                        path,
                        size: Buffer.byteLength(content),
                        contentType: 'text/plain',
                        ...extra,
                    },
                    fileContent: content,
                })
            ).fsEntry;

        const readBack = async (entry: FSEntry): Promise<string> => {
            const result = await fs.readContent(entry, {});
            const chunks: Buffer[] = [];
            for await (const chunk of result.body) {
                chunks.push(Buffer.from(chunk));
            }
            return Buffer.concat(chunks).toString();
        };

        const at = (path: string) =>
            server.stores.fsEntry.getEntryByPath(path, {
                useTryHardRead: true,
                skipCache: true,
            });

        const names = async (dir: string): Promise<string[]> => {
            const parent = (await at(dir))!;
            return (await fs.listDirectory(parent.uuid))
                .map((entry) => entry.name)
                .sort();
        };

        const caught = async (run: () => Promise<unknown>) => {
            let error: unknown;
            try {
                await run();
            } catch (e) {
                error = e;
            }
            expect(error).toBeInstanceOf(HttpError);
            return error as HttpError;
        };

        it('refuses a default write whose name folds onto a sibling, leaving the sibling intact', async () => {
            const dir = await freshDir();
            const original = await write(`${dir}/😀.txt`, 'grinning');

            const error = await caught(() =>
                write(`${dir}/😁.txt`, 'beaming', { overwrite: true }),
            );
            expect(error.statusCode).toBe(409);
            expect(error.legacyCode).toBe('conflict');

            expect(await names(dir)).toEqual(['😀.txt']);
            const kept = (await at(`${dir}/😀.txt`))!;
            expect(kept.uuid).toBe(original.uuid);
            expect(await readBack(kept)).toBe('grinning');
        });

        it('refuses an accent-only twin the same way', async () => {
            const dir = await freshDir();
            await write(`${dir}/résumé.pdf`, 'fr');

            const error = await caught(() =>
                write(`${dir}/resume.pdf`, 'en', { overwrite: true }),
            );
            expect(error.statusCode).toBe(409);
            expect(await names(dir)).toEqual(['résumé.pdf']);
            expect(await readBack((await at(`${dir}/résumé.pdf`))!)).toBe('fr');
        });

        it('dedupes a write onto a folded name when asked, and offers the usual prompt otherwise', async () => {
            const dir = await freshDir();
            await write(`${dir}/😀.txt`, 'grinning');

            const deduped = await write(`${dir}/😁.txt`, 'beaming', {
                dedupeName: true,
            });
            expect(deduped.name).toBe('😁 (1).txt');
            expect(await readBack(deduped)).toBe('beaming');

            const error = await caught(() =>
                write(`${dir}/😁.txt`, 'beaming', { overwrite: false }),
            );
            expect(error.statusCode).toBe(409);
            expect(error.legacyCode).toBe('item_with_same_name_exists');
            expect(error.fields?.entry_name).toBe('😀.txt');
            expect(await readBack((await at(`${dir}/😀.txt`))!)).toBe(
                'grinning',
            );
        });

        it('refuses a signed upload onto a folded name before handing out a URL', async () => {
            const dir = await freshDir();
            await write(`${dir}/😀.txt`, 'grinning');

            const error = await caught(() =>
                fs.startUrlWrite(userId, {
                    fileMetadata: {
                        path: `${dir}/😁.txt`,
                        size: 7,
                        contentType: 'text/plain',
                        overwrite: true,
                    },
                }),
            );
            expect(error.statusCode).toBe(409);
        });

        it('still overwrites a case-only spelling of the same file in place', async () => {
            const dir = await freshDir();
            const original = await write(`${dir}/Notes.txt`, 'one');

            const replaced = await write(`${dir}/notes.txt`, 'two', {
                overwrite: true,
            });
            expect(replaced.uuid).toBe(original.uuid);
            expect(await names(dir)).toEqual(['notes.txt']);
            expect(await readBack(replaced)).toBe('two');
        });

        // The upload a client makes straight to storage, then confirms.
        const signedWrite = async (path: string, content: string) => {
            const started = await fs.startUrlWrite(userId, {
                fileMetadata: {
                    path,
                    size: Buffer.byteLength(content),
                    contentType: 'text/plain',
                    overwrite: true,
                },
            });
            await fetch(started.url!, {
                method: 'PUT',
                body: content,
                headers: { 'content-type': 'text/plain' },
            });
            return fs.completeUrlWrite(userId, { uploadId: started.sessionId });
        };

        it('overwrites a case-only spelling in place through a signed upload', async () => {
            const dir = await freshDir();
            const original = await write(`${dir}/Notes.txt`, 'one');

            const completed = await signedWrite(`${dir}/notes.txt`, 'two');
            expect(completed.wasOverwrite).toBe(true);
            expect(completed.fsEntry.uuid).toBe(original.uuid);
            expect(await names(dir)).toEqual(['notes.txt']);
            expect(await readBack(completed.fsEntry)).toBe('two');
        });

        it('overwrites a case-only spelling in place through a signed batch upload', async () => {
            const dir = await freshDir();
            const original = await write(`${dir}/Notes.txt`, 'one');

            const [started] = await fs.batchStartUrlWrites(userId, [
                {
                    fileMetadata: {
                        path: `${dir}/notes.txt`,
                        size: 3,
                        contentType: 'text/plain',
                        overwrite: true,
                    },
                },
            ]);
            await fetch(started!.url!, { method: 'PUT', body: 'two' });
            const [completed] = await fs.batchCompleteUrlWrite(userId, [
                { uploadId: started!.sessionId },
            ]);
            expect(completed?.wasOverwrite).toBe(true);
            expect(completed?.fsEntry.uuid).toBe(original.uuid);
            expect(await names(dir)).toEqual(['notes.txt']);
        });

        it('keeps the one of two new case-only spellings a refused signed batch landed, once the upload retries each and aborts the rest', async () => {
            const dir = await freshDir();
            const contents = ['UPPER', 'lower'];
            const started = await fs.batchStartUrlWrites(
                userId,
                ['README.md', 'readme.md'].map((name) => ({
                    fileMetadata: {
                        path: `${dir}/${name}`,
                        size: 5,
                        contentType: 'text/plain',
                    },
                })),
            );
            await Promise.all(
                started.map((item, i) =>
                    fetch(item.url!, { method: 'PUT', body: contents[i] }),
                ),
            );

            const error = await caught(() =>
                fs.batchCompleteUrlWrite(
                    userId,
                    started.map((item) => ({ uploadId: item.sessionId })),
                ),
            );
            expect(error.statusCode).toBe(409);

            const retried = await Promise.allSettled(
                started.map((item) =>
                    fs.completeUrlWrite(userId, { uploadId: item.sessionId }),
                ),
            );
            for (const [i, result] of retried.entries()) {
                if (result.status === 'rejected') {
                    await fs.abortUrlWrite(userId, started[i]!.sessionId);
                }
            }

            const listed = await names(dir);
            expect({
                retried: retried.map((result) =>
                    result.status === 'fulfilled'
                        ? 'completed'
                        : (result.reason as HttpError).statusCode,
                ),
                listed,
                read: await Promise.all(
                    listed.map(async (name) =>
                        readBack((await at(`${dir}/${name}`))!).catch(
                            (e: HttpError) => e.statusCode,
                        ),
                    ),
                ),
            }).toEqual({
                retried: ['completed', 409],
                listed: ['README.md'],
                read: ['UPPER'],
            });
        });

        it('writes into a folder spelled in another case or form, under its stored path', async () => {
            const dir = await freshDir();
            await fs.mkdir(userId, { path: `${dir}/Café` });
            const respelled = `${dir}/café`.replace(
                'é',
                'é',
            );

            const written = await write(`${respelled}/plain.txt`, 'one');
            expect(written.path).toBe(`${dir}/Café/plain.txt`);
            expect(await names(`${dir}/Café`)).toEqual(['plain.txt']);

            const signed = await signedWrite(`${respelled}/signed.txt`, 'two');
            expect(signed.fsEntry.path).toBe(`${dir}/Café/signed.txt`);

            const replaced = await write(`${respelled}/plain.txt`, 'three', {
                overwrite: true,
            });
            expect(replaced.uuid).toBe(written.uuid);
            expect(replaced.path).toBe(`${dir}/Café/plain.txt`);
            expect(await names(`${dir}/Café`)).toEqual([
                'plain.txt',
                'signed.txt',
            ]);
            expect(await readBack(replaced)).toBe('three');
        });

        it('creates a missing folder under a respelled folder at its stored path', async () => {
            const dir = await freshDir();
            await fs.mkdir(userId, { path: `${dir}/Photos` });

            const written = await write(`${dir}/photos/New/deep.txt`, 'one', {
                createMissingParents: true,
            });
            expect(written.path).toBe(`${dir}/Photos/New/deep.txt`);
            expect((await at(`${dir}/Photos/New`))?.path).toBe(
                `${dir}/Photos/New`,
            );
        });

        it('refuses a batch that reaches one file through two spellings of its folder', async () => {
            const dir = await freshDir();
            await fs.mkdir(userId, { path: `${dir}/Photos` });

            const error = await caught(() =>
                fs.batchWrites(userId, [
                    {
                        fileMetadata: {
                            path: `${dir}/Photos/a.txt`,
                            size: 1,
                            contentType: 'text/plain',
                        },
                        fileContent: 'A',
                    },
                    {
                        fileMetadata: {
                            path: `${dir}/photos/a.txt`,
                            size: 1,
                            contentType: 'text/plain',
                        },
                        fileContent: 'B',
                    },
                ]),
            );
            expect(error.statusCode).toBe(409);
            expect(await names(`${dir}/Photos`)).toEqual([]);
        });

        it('refuses an overwriting batch that reaches one file through two spellings, before uploading', async () => {
            const dir = await freshDir();
            const original = await write(`${dir}/Photos/a.txt`, 'kept', {
                createMissingParents: true,
            });

            const error = await caught(() =>
                fs.batchWrites(userId, [
                    {
                        fileMetadata: {
                            path: `${dir}/Photos/a.txt`,
                            size: 1,
                            contentType: 'text/plain',
                            overwrite: true,
                        },
                        fileContent: 'A',
                    },
                    {
                        fileMetadata: {
                            path: `${dir}/photos/a.txt`,
                            size: 1,
                            contentType: 'text/plain',
                            overwrite: true,
                        },
                        fileContent: 'B',
                    },
                ]),
            );
            expect(error.statusCode).toBe(409);
            expect(await readBack((await at(`${dir}/Photos/a.txt`))!)).toBe(
                'kept',
            );
            expect((await at(`${dir}/Photos/a.txt`))!.uuid).toBe(original.uuid);
        });

        it('overwrites an NFD spelling of a stored name in place, signed or not', async () => {
            const dir = await freshDir();
            const nfc = `${dir}/r\u00e9sum\u00e9.txt`;
            const nfd = nfc.normalize('NFD');
            expect(nfd).not.toBe(nfc);
            const original = await write(nfc, 'one');

            const replaced = await write(nfd, 'two', { overwrite: true });
            expect(replaced.uuid).toBe(original.uuid);
            expect(await names(dir)).toHaveLength(1);

            const completed = await signedWrite(nfd, 'three');
            expect(completed.wasOverwrite).toBe(true);
            expect(completed.fsEntry.uuid).toBe(original.uuid);
            expect(await names(dir)).toHaveLength(1);
            expect(await readBack(completed.fsEntry)).toBe('three');
        });

        it('reads nothing at a folded name, without caching the sibling under it', async () => {
            const dir = await freshDir();
            const original = await write(`${dir}/😀.txt`, 'grinning');
            const requested = `${dir}/😁.txt`;

            expect(
                await server.stores.fsEntry.getEntryByPath(requested),
            ).toBeNull();
            expect(
                await resolveNode(server.stores.fsEntry, { path: requested }),
            ).toBeNull();
            expect(
                await server.stores.fsEntry.getEntriesByPathsForUser(userId, [
                    requested,
                ]),
            ).toEqual([null]);
            expect(
                await server.clients.redis.get(
                    `prodfsv2:fsentry:path:any:${requested}`,
                ),
            ).toBeNull();

            const exact = await server.stores.fsEntry.getEntryByPath(
                `${dir}/😀.txt`,
            );
            expect(exact?.uuid).toBe(original.uuid);
        });

        it('reads a case-only or NFD spelling of a name as the stored entry', async () => {
            const dir = await freshDir();
            const original = await write(`${dir}/café.txt`, 'nfc');

            const nfd = `${dir}/café.txt`.normalize('NFD');
            expect(nfd).not.toBe(`${dir}/café.txt`);
            expect(
                (await server.stores.fsEntry.getEntryByPath(nfd))?.uuid,
            ).toBe(original.uuid);
            expect(
                (await server.stores.fsEntry.getEntryByPath(`${dir}/CAFÉ.txt`))
                    ?.uuid,
            ).toBe(original.uuid);
        });

        it('does not walk a path-less legacy row onto a folded name', async () => {
            const dir = await freshDir();
            const original = await write(`${dir}/😀.txt`, 'grinning');
            await server.clients.db.write(
                'UPDATE fsentries SET path = NULL WHERE uuid = ?',
                [original.uuid],
            );
            await server.stores.fsEntry.invalidateEntryCacheByUuid(
                original.uuid,
            );

            expect(await at(`${dir}/😁.txt`)).toBeNull();
            expect((await at(`${dir}/😀.txt`))?.uuid).toBe(original.uuid);
        });

        it('keeps names the collation folds but the unique key does not apart', async () => {
            const dir = await freshDir();
            const hiragana = await write(`${dir}/あ.txt`, 'hiragana');
            const katakana = await write(`${dir}/ア.txt`, 'katakana');
            const emoji = await write(`${dir}/❤️.txt`, 'with selector');
            const bare = await write(`${dir}/❤.txt`, 'bare');

            for (const [entry, content] of [
                [hiragana, 'hiragana'],
                [katakana, 'katakana'],
                [emoji, 'with selector'],
                [bare, 'bare'],
            ] as const) {
                const found = await server.stores.fsEntry.getEntryByPath(
                    entry.path,
                );
                expect(found?.uuid).toBe(entry.uuid);
                expect(await readBack(found!)).toBe(content);
            }
        });

        it('refuses a mkdir whose name folds onto a sibling folder instead of returning it', async () => {
            const dir = await freshDir();
            const work = await fs.mkdir(userId, { path: `${dir}/📁 Work` });

            const error = await caught(() =>
                fs.mkdir(userId, { path: `${dir}/📂 Work` }),
            );
            expect(error.statusCode).toBe(409);

            const deduped = await fs.mkdir(userId, {
                path: `${dir}/📂 Work`,
                dedupeName: true,
            });
            expect(deduped.name).toBe('📂 Work (1)');
            expect(deduped.uuid).not.toBe(work.uuid);

            const nested = await caught(() =>
                fs.mkdir(userId, {
                    path: `${dir}/📂 Work/inner`,
                    createMissingParents: true,
                }),
            );
            expect(nested.statusCode).toBe(409);
            expect(await fs.listDirectory(work.uuid)).toEqual([]);
        });

        // Only MySQL's path collation folds kana; the emulation does not.
        it.skipIf(label !== 'MySQL')(
            'refuses a mkdir whose path only the path collation folds onto a sibling folder',
            async () => {
                const dir = await freshDir();
                await fs.mkdir(userId, { path: `${dir}/あ` });
                const error = await caught(() =>
                    fs.mkdir(userId, { path: `${dir}/ア` }),
                );
                expect(error.statusCode).toBe(409);
                expect(await names(dir)).toEqual(['あ']);
            },
        );

        it('still returns the existing folder for a case-only mkdir', async () => {
            const dir = await freshDir();
            const created = await fs.mkdir(userId, { path: `${dir}/Photos` });
            const again = await fs.mkdir(userId, { path: `${dir}/photos` });
            expect(again.uuid).toBe(created.uuid);
        });

        it('refuses touch and rename onto a folded name', async () => {
            const dir = await freshDir();
            await write(`${dir}/😀.txt`, 'grinning');
            const other = await write(`${dir}/other.txt`, 'other');

            const touched = await caught(() =>
                fs.touch(userId, { path: `${dir}/😁.txt` }),
            );
            expect(touched.statusCode).toBe(409);

            const renamed = await caught(() =>
                runWithContext({ actor }, () =>
                    fs.rename(userId, other, '😁.txt'),
                ),
            );
            expect(renamed.statusCode).toBe(409);
            expect(renamed.message).toContain('`😀.txt`');
            expect(await names(dir)).toEqual(['other.txt', '😀.txt']);
        });

        it('dedupes or refuses a shortcut onto a folded name', async () => {
            const dir = await freshDir();
            await write(`${dir}/😀.txt`, 'grinning');
            const target = await write(`${dir}/target.txt`, 'target');
            const parent = (await at(dir))!;

            const refused = await caught(() =>
                fs.mkshortcut(userId, { parent, name: '😁.txt', target }),
            );
            expect(refused.statusCode).toBe(409);
            const deduped = await fs.mkshortcut(userId, {
                parent,
                name: '😁.txt',
                target,
                dedupeName: true,
            });
            expect(deduped.name).toBe('😁 (1).txt');
        });

        it('never replaces a folded occupant on an overwriting move or copy', async () => {
            const dest = await freshDir();
            const src = await freshDir();
            const occupant = await write(`${dest}/😀.txt`, 'occupant');
            const moving = await write(`${src}/😁.txt`, 'moving');
            const destination = (await at(dest))!;

            const moveError = await caught(() =>
                runWithContext({ actor }, () =>
                    fs.move(userId, {
                        source: moving,
                        destinationParent: destination,
                        overwrite: true,
                    }),
                ),
            );
            expect(moveError.statusCode).toBe(409);
            expect(moveError.legacyCode).toBe('conflict');

            const copyError = await caught(() =>
                runWithContext({ actor }, () =>
                    fs.copy(userId, {
                        source: moving,
                        destinationParent: destination,
                        overwrite: true,
                    }),
                ),
            );
            expect(copyError.statusCode).toBe(409);

            const prompt = await caught(() =>
                runWithContext({ actor }, () =>
                    fs.move(userId, {
                        source: moving,
                        destinationParent: destination,
                    }),
                ),
            );
            expect(prompt.legacyCode).toBe('item_with_same_name_exists');
            expect(prompt.fields?.entry_name).toBe('😀.txt');

            const copyPrompt = await caught(() =>
                runWithContext({ actor }, () =>
                    fs.copy(userId, {
                        source: moving,
                        destinationParent: destination,
                    }),
                ),
            );
            expect(copyPrompt.legacyCode).toBe('item_with_same_name_exists');
            expect(copyPrompt.fields?.entry_name).toBe('😀.txt');

            expect(await names(dest)).toEqual(['😀.txt']);
            const kept = (await at(`${dest}/😀.txt`))!;
            expect(kept.uuid).toBe(occupant.uuid);
            expect(await readBack(kept)).toBe('occupant');

            const copied = await runWithContext({ actor }, () =>
                fs.copy(userId, {
                    source: moving,
                    destinationParent: destination,
                    dedupeName: true,
                }),
            );
            expect(copied.name).toBe('😁 (1).txt');
            const moved = await runWithContext({ actor }, () =>
                fs.move(userId, {
                    source: moving,
                    destinationParent: destination,
                    overwrite: true,
                    dedupeName: true,
                }),
            );
            expect(moved.name).toBe('😁 (2).txt');
            expect(await names(dest)).toEqual([
                '😀.txt',
                '😁 (1).txt',
                '😁 (2).txt',
            ]);
        });

        it('copies an item onto a folded spelling of its own name as onto itself', async () => {
            const dir = await freshDir();
            const source = await write(`${dir}/😀.txt`, 'grinning');
            const destinationParent = (await at(dir))!;
            const copy = (extra: Record<string, unknown>) =>
                runWithContext({ actor }, () =>
                    fs.copy(userId, {
                        source,
                        destinationParent,
                        newName: '😁.txt',
                        ...extra,
                    }),
                );

            const overItself = await caught(() => copy({ overwrite: true }));
            expect(overItself.statusCode).toBe(400);
            const prompt = await caught(() => copy({}));
            expect(prompt.legacyCode).toBe('item_with_same_name_exists');
            expect(prompt.fields?.entry_name).toBe('😀.txt');
            expect((await copy({ dedupeName: true })).name).toBe('😁 (1).txt');
            expect(await names(dir)).toEqual(['😀.txt', '😁 (1).txt']);
        });

        it('still replaces a case-only occupant on an overwriting move', async () => {
            const dest = await freshDir();
            const src = await freshDir();
            await write(`${dest}/Report.txt`, 'old');
            const moving = await write(`${src}/report.txt`, 'new');
            const destination = (await at(dest))!;

            const moved = await runWithContext({ actor }, () =>
                fs.move(userId, {
                    source: moving,
                    destinationParent: destination,
                    overwrite: true,
                }),
            );
            expect(moved.uuid).toBe(moving.uuid);
            expect(await names(dest)).toEqual(['report.txt']);
        });

        const storedPath = async (entry: FSEntry) =>
            (
                (await server.clients.db.pread(
                    'SELECT path FROM fsentries WHERE uuid = ?',
                    [entry.uuid],
                )) as Array<{ path: string }>
            )[0]?.path;

        it('renames a folder without taking the subtree of a sibling its path folds onto', async () => {
            const dir = await freshDir();
            const hiragana = await fs.mkdir(userId, { path: `${dir}/あ` });
            const inHiragana = await write(`${dir}/あ/one.txt`, 'one');
            // `name` keeps the two kana apart and `path` folds them, so such a
            // pair can sit in old rows. Placed by hand: no create accepts it.
            const katakana = await fs.mkdir(userId, { path: `${dir}/other` });
            const inKatakana = await write(`${dir}/other/two.txt`, 'two');
            await server.clients.db.write(
                'UPDATE fsentries SET name = ?, path = ? WHERE uuid = ?',
                ['ア', `${dir}/ア`, katakana.uuid],
            );
            await server.clients.db.write(
                'UPDATE fsentries SET path = ? WHERE uuid = ?',
                [`${dir}/ア/two.txt`, inKatakana.uuid],
            );

            await runWithContext({ actor }, () =>
                fs.rename(userId, hiragana, 'renamed'),
            );

            expect(await storedPath(inHiragana)).toBe(
                `${dir}/renamed/one.txt`,
            );
            expect(await storedPath(inKatakana)).toBe(`${dir}/ア/two.txt`);
        });

        it('takes along descendants stored under another spelling of the renamed folder', async () => {
            const dir = await freshDir();
            const folder = await fs.mkdir(userId, { path: `${dir}/Photos` });
            const nested = await fs.mkdir(userId, {
                path: `${dir}/Photos/2024/trip`,
                createMissingParents: true,
            });
            // Rows written before folders resolved to their stored spelling.
            for (const sub of ['2024', '2024/trip']) {
                const entry = (await at(`${dir}/Photos/${sub}`))!;
                await server.clients.db.write(
                    'UPDATE fsentries SET path = ? WHERE uuid = ?',
                    [`${dir}/photos/${sub}`, entry.uuid],
                );
            }
            await server.clients.redis.flushall();
            expect(await storedPath(nested)).toBe(`${dir}/photos/2024/trip`);

            await runWithContext({ actor }, () =>
                fs.rename(userId, folder, 'Pictures'),
            );

            expect(await storedPath(nested)).toBe(`${dir}/Pictures/2024/trip`);
        });

        // Older rows can store a `path` spelled differently from the names on
        // their parent chain; the path collation still matches the real one.
        const spellPathStale = async (dir: string, inFolder: boolean) => {
            const stale: Array<[string, string]> = inFolder
                ? [
                      [`${dir}/Résumés`, `${dir}/Resumes`],
                      [`${dir}/Résumés/a.txt`, `${dir}/Resumes/a.txt`],
                  ]
                : [[`${dir}/Résumé.txt`, `${dir}/Resume.txt`]];
            for (const [real, spelled] of stale) {
                const entry = (await at(real))!;
                await server.clients.db.write(
                    'UPDATE fsentries SET path = ? WHERE uuid = ?',
                    [spelled, entry.uuid],
                );
            }
            await server.clients.redis.flushall();
        };

        const withStalePath = async (inFolder: boolean) => {
            const dir = await freshDir();
            const real = inFolder
                ? `${dir}/Résumés/a.txt`
                : `${dir}/Résumé.txt`;
            const file = await write(real, 'one', { createMissingParents: true });
            await spellPathStale(dir, inFolder);
            return { dir, real, file };
        };

        // Lets the listeners a write sets off finish their own reads first.
        const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

        const countQueries = async <T>(run: () => Promise<T>) => {
            await settle();
            const db = server.clients.db as unknown as Record<
                string,
                (...args: unknown[]) => unknown
            >;
            const counts = { reads: 0, writes: 0 };
            const originals = new Map<string, (...args: unknown[]) => unknown>();
            for (const method of ['read', 'pread', 'tryHardRead', 'write']) {
                const original = db[method]!;
                originals.set(method, original);
                db[method] = (...args: unknown[]) => {
                    if (method === 'write') counts.writes++;
                    else counts.reads++;
                    return original.apply(db, args);
                };
            }
            try {
                return { result: await run(), ...counts };
            } finally {
                for (const [method, original] of originals) {
                    db[method] = original;
                }
            }
        };

        describe.each([
            ['its own name', false],
            ['a parent folder', true],
        ])('an entry whose stored path spells %s differently', (_label, inFolder) => {
            it('is overwritten, touched and copied over by its real name', async () => {
                const { dir, real, file } = await withStalePath(inFolder);
                const replaced = await write(real, 'two', { overwrite: true });
                expect(replaced.uuid).toBe(file.uuid);
                expect(await readBack(replaced)).toBe('two');
                expect(await storedPath(file)).toBe(real);

                await spellPathStale(dir, inFolder);
                const touched = await fs.touch(userId, { path: real });
                expect(touched.uuid).toBe(file.uuid);

                await spellPathStale(dir, inFolder);
                const src = await freshDir();
                const source = await write(
                    `${src}/${real.split('/').pop()}`,
                    'three',
                );
                const parent = (await at(real.slice(0, real.lastIndexOf('/'))))!;
                const copied = await runWithContext({ actor }, () =>
                    fs.copy(userId, {
                        source,
                        destinationParent: parent,
                        overwrite: true,
                    }),
                );
                expect(await readBack(copied)).toBe('three');
                expect(await fs.listDirectory(parent.uuid)).toHaveLength(1);
            });

            it('heals on the first read; later reads take one query and write nothing', async () => {
                const { real, file } = await withStalePath(inFolder);
                const first = await countQueries(() =>
                    server.stores.fsEntry.getEntryByPath(real),
                );
                expect(first.result?.uuid).toBe(file.uuid);
                expect(first.result?.path).toBe(real);
                expect(first.writes).toBe(inFolder ? 2 : 1);
                expect(await storedPath(file)).toBe(real);

                const cached = await countQueries(() =>
                    server.stores.fsEntry.getEntryByPath(real),
                );
                expect(cached.result?.uuid).toBe(file.uuid);
                expect(cached.reads + cached.writes).toBe(0);

                await server.clients.redis.flushall();
                const uncached = await countQueries(() =>
                    server.stores.fsEntry.getEntryByPath(real),
                );
                expect(uncached.result?.uuid).toBe(file.uuid);
                expect(uncached).toMatchObject({ reads: 1, writes: 0 });
            });
        });

        it('walks the parent chain on a replica when a hard read finds no other spelling of the path', async () => {
            const dir = await freshDir();
            const db = server.clients.db as unknown as {
                pread: (sql: string, params?: unknown[]) => unknown;
            };
            const original = db.pread;
            let primaryWalks = 0;
            db.pread = (sql, params) => {
                if (sql.includes('WITH RECURSIVE')) primaryWalks++;
                return original.call(db, sql, params);
            };
            try {
                const missing = await server.stores.fsEntry.getEntryByPath(
                    `${dir}/not-there.txt`,
                    { useTryHardRead: true, skipCache: true },
                );
                expect(missing).toBeNull();
            } finally {
                db.pread = original;
            }
            expect(primaryWalks).toBe(0);
        });

        it('reads either of two names only the path collation folds together without writing', async () => {
            const dir = await freshDir();
            const hiragana = await write(`${dir}/あ.txt`, 'hiragana');
            const katakana = await write(`${dir}/ア.txt`, 'katakana');
            for (const entry of [hiragana, katakana]) {
                await server.clients.redis.flushall();
                const read = await countQueries(() =>
                    server.stores.fsEntry.getEntryByPath(entry.path),
                );
                expect(read.result?.uuid).toBe(entry.uuid);
                expect(read.writes).toBe(0);
                expect(read.reads).toBeLessThanOrEqual(3);
            }
        });

        it('takes one query for a plain hit and two for a missing path, and none from the cache', async () => {
            const dir = await freshDir();
            const file = await write(`${dir}/plain.txt`, 'plain');
            await server.clients.redis.flushall();
            const hit = await countQueries(() =>
                server.stores.fsEntry.getEntryByPath(file.path),
            );
            expect(hit.result?.uuid).toBe(file.uuid);
            expect(hit).toMatchObject({ reads: 1, writes: 0 });
            const cached = await countQueries(() =>
                server.stores.fsEntry.getEntryByPath(file.path),
            );
            expect(cached).toMatchObject({ reads: 0, writes: 0 });
            const missing = await countQueries(() =>
                server.stores.fsEntry.getEntryByPath(`${dir}/missing.txt`),
            );
            expect(missing.result).toBeNull();
            expect(missing).toMatchObject({ reads: 2, writes: 0 });
        });

        it('reads a name in another case under full case mapping as the stored entry', async () => {
            const dir = await freshDir();
            for (const [stored, requested] of [
                ['ΟΔΟΣ.txt', 'οδος.txt'],
                ['λόγος.txt', 'ΛΌΓΟΣ.TXT'],
                ['Straße.txt', 'STRASSE.txt'],
                ['İstanbul.txt', 'istanbul.txt'],
            ] as const) {
                const entry = await write(`${dir}/${stored}`, stored);
                const found = await server.stores.fsEntry.getEntryByPath(
                    `${dir}/${requested}`,
                );
                expect(found?.uuid).toBe(entry.uuid);
            }
        });

        // Replica reads leave out `hidden` rows; primary reads still see them.
        const withLaggingReplica = async <T>(
            hidden: Set<string>,
            run: () => Promise<T>,
        ): Promise<T> => {
            const db = server.clients.db as unknown as Record<string, unknown>;
            const read = db.read as (
                sql: string,
                params?: unknown[],
            ) => Promise<Array<Record<string, unknown>>>;
            const replica = async (sql: string, params?: unknown[]) =>
                (await read.call(db, sql, params)).filter(
                    (row) => !hidden.has(row.uuid as string),
                );
            const patched = {
                read: replica,
                replicaRead: replica,
                // SQLite's pread goes through read.
                pread: (sql: string, params?: unknown[]) =>
                    read.call(db, sql, params),
                hasReadReplica: () => true,
            };
            const own = Object.keys(patched).filter((key) =>
                Object.hasOwn(db, key),
            );
            const saved = Object.fromEntries(own.map((key) => [key, db[key]]));
            Object.assign(db, patched);
            try {
                return await run();
            } finally {
                for (const key of Object.keys(patched)) delete db[key];
                Object.assign(db, saved);
            }
        };

        it('answers a mkdir that races a folded name the replica has not seen yet with 409', async () => {
            const dir = await freshDir();
            const work = await fs.mkdir(userId, { path: `${dir}/📁 Work` });
            await server.clients.redis.flushall();

            await withLaggingReplica(new Set([work.uuid]), async () => {
                const found = await server.stores.fsEntry.getEntryByPath(
                    `${dir}/📂 Work`,
                    { useTryHardRead: true, foldedNames: true },
                );
                expect(found?.uuid).toBe(work.uuid);

                const error = await caught(() =>
                    fs.mkdir(userId, { path: `${dir}/📂 Work` }),
                );
                expect(error.statusCode).toBe(409);
            });
            expect(await names(dir)).toEqual(['📁 Work']);
        });

        // Replica reads answer each row in `stale` with the row it replaced,
        // as a replica does that hasn't caught up; primary reads see the new
        // one. Plain reads also leave out `unseen` rows, for a lookup that
        // missed before a hard read found the stale row.
        const withStaleReplica = async <T>(
            stale: Map<string, Record<string, unknown>>,
            run: () => Promise<T>,
            unseen = new Set<string>(),
        ): Promise<T> => {
            const db = server.clients.db as unknown as Record<string, unknown>;
            const read = db.read as (
                sql: string,
                params?: unknown[],
            ) => Promise<Array<Record<string, unknown>>>;
            const replica = async (
                sql: string,
                params?: unknown[],
                hide = new Set<string>(),
            ) =>
                (await read.call(db, sql, params))
                    .filter((row) => !hide.has(row.uuid as string))
                    .map((row) => {
                    const before = stale.get(row.uuid as string);
                    if (!before) return row;
                    const swapped = { ...row };
                    for (const key of Object.keys(row)) {
                        if (key in before) swapped[key] = before[key];
                    }
                    return swapped;
                });
            const patched = {
                read: (sql: string, params?: unknown[]) =>
                    replica(sql, params, unseen),
                replicaRead: (sql: string, params?: unknown[]) =>
                    replica(sql, params),
                // SQLite's pread goes through read.
                pread: (sql: string, params?: unknown[]) =>
                    read.call(db, sql, params),
                hasReadReplica: () => true,
            };
            const own = Object.keys(patched).filter((key) =>
                Object.hasOwn(db, key),
            );
            const saved = Object.fromEntries(own.map((key) => [key, db[key]]));
            Object.assign(db, patched);
            try {
                return await run();
            } finally {
                for (const key of Object.keys(patched)) delete db[key];
                Object.assign(db, saved);
            }
        };

        it('returns the folder a mkdir raced, not one the replica still shows after its removal', async () => {
            const dir = await freshDir();
            const removed = await fs.mkdir(userId, { path: `${dir}/Work` });
            const [removedRow] = (await server.clients.db.pread(
                'SELECT * FROM fsentries WHERE uuid = ?',
                [removed.uuid],
            )) as Array<Record<string, unknown>>;
            // SQLite hands a removed row's id to the next row, which MySQL never does.
            await write(`${dir}/later.txt`, 'later');
            await runWithContext({ actor }, () =>
                fs.remove(userId, { entry: removed, recursive: true }),
            );
            const current = await fs.mkdir(userId, { path: `${dir}/Work` });
            await server.clients.redis.flushall();

            const made = await withStaleReplica(
                new Map([[current.uuid, removedRow!]]),
                () => fs.mkdir(userId, { path: `${dir}/Work` }),
                new Set([current.uuid]),
            );
            expect(made.uuid).toBe(current.uuid);
        });

        it('replaces an occupant on an overwriting move while the replica still shows the one it replaced', async () => {
            const dest = await freshDir();
            const src = await freshDir();
            const removed = await write(`${dest}/report.txt`, 'removed');
            // SQLite hands a removed row's id to the next row, which MySQL never does.
            await write(`${dest}/later.txt`, 'later');
            const [removedRow] = (await server.clients.db.pread(
                'SELECT * FROM fsentries WHERE uuid = ?',
                [removed.uuid],
            )) as Array<Record<string, unknown>>;
            await runWithContext({ actor }, () =>
                fs.remove(userId, { entry: removed }),
            );
            const occupant = await write(`${dest}/report.txt`, 'occupant');
            const moving = await write(`${src}/REPORT.txt`, 'moving');
            const destination = (await at(dest))!;
            await server.clients.redis.flushall();

            const moved = await withStaleReplica(
                new Map([[occupant.uuid, removedRow!]]),
                () =>
                    runWithContext({ actor }, () =>
                        fs.move(userId, {
                            source: moving,
                            destinationParent: destination,
                            overwrite: true,
                        }),
                    ),
            );
            expect(moved.uuid).toBe(moving.uuid);
            expect(await names(dest)).toEqual(['REPORT.txt', 'later.txt']);
            expect(await readBack((await at(`${dest}/REPORT.txt`))!)).toBe(
                'moving',
            );
        });

        it.each(['move', 'copy'] as const)(
            'keeps an entry renamed away from the name an overwriting %s takes, while the replica still shows it there',
            async (op) => {
                const dest = await freshDir();
                const src = await freshDir();
                const renamed = await write(`${dest}/report.txt`, 'kept');
                const [staleRow] = (await server.clients.db.pread(
                    'SELECT * FROM fsentries WHERE uuid = ?',
                    [renamed.uuid],
                )) as Array<Record<string, unknown>>;
                await runWithContext({ actor }, () =>
                    fs.rename(userId, renamed, 'archive.txt'),
                );
                const occupant = await write(`${dest}/report.txt`, 'occupant');
                const incoming = await write(`${src}/report.txt`, 'incoming');
                const destination = (await at(dest))!;
                await server.clients.redis.flushall();

                await withStaleReplica(
                    new Map([[occupant.uuid, staleRow!]]),
                    () =>
                        runWithContext({ actor }, () =>
                            fs[op](userId, {
                                source: incoming,
                                destinationParent: destination,
                                overwrite: true,
                            }),
                        ),
                );
                expect(await names(dest)).toEqual([
                    'archive.txt',
                    'report.txt',
                ]);
                expect(
                    await readBack((await at(`${dest}/archive.txt`))!),
                ).toBe('kept');
                expect(
                    await readBack((await at(`${dest}/report.txt`))!),
                ).toBe('incoming');
            },
        );

        it('treats a folder only the collation matches as missing, not as holding the name', async () => {
            const dir = await freshDir();
            const file = await write(`${dir}/😀dir/file.txt`, 'original', {
                createMissingParents: true,
            });
            const requested = `${dir}/😁dir/file.txt`;

            expect(
                await server.stores.fsEntry.getEntryByPath(requested, {
                    foldedNames: true,
                }),
            ).toBeNull();
            expect(
                await server.stores.fsEntry.getEntryByPath(requested, {
                    useTryHardRead: true,
                    foldedNames: true,
                }),
            ).toBeNull();

            const missing = await caught(() =>
                write(requested, 'replacement', { overwrite: true }),
            );
            expect(missing.statusCode).toBe(404);
            const taken = await caught(() =>
                write(requested, 'replacement', {
                    overwrite: true,
                    createMissingParents: true,
                }),
            );
            expect(taken.statusCode).toBe(409);
            expect(taken.message).toContain('😁dir');

            expect(await names(dir)).toEqual(['😀dir']);
            const kept = (await at(`${dir}/😀dir/file.txt`))!;
            expect(kept.uuid).toBe(file.uuid);
            expect(await readBack(kept)).toBe('original');
        });

        // Only MySQL's path collation folds kana; the emulation does not.
        it.skipIf(label !== 'MySQL')(
            'writes into a folder whose path only the path collation folds onto a sibling folder',
            async () => {
                const dir = await freshDir();
                const file = await write(`${dir}/あ/file.txt`, 'hiragana', {
                    createMissingParents: true,
                });
                const written = await write(`${dir}/ア/file.txt`, 'katakana', {
                    createMissingParents: true,
                });
                expect(written.uuid).not.toBe(file.uuid);
                expect(await names(dir)).toEqual(['あ', 'ア']);
                expect(await readBack((await at(`${dir}/あ/file.txt`))!)).toBe(
                    'hiragana',
                );
                expect(await readBack((await at(`${dir}/ア/file.txt`))!)).toBe(
                    'katakana',
                );
            },
        );

        it.each([
            ['the folder and the file store', true],
            ['only the file stores', false],
        ])(
            'refuses a rename onto a taken name when %s the folder under another spelling',
            async (_label, folderStale) => {
                const dir = await freshDir();
                const a = await write(`${dir}/Résumés/a.txt`, 'a', {
                    createMissingParents: true,
                });
                const b = await write(`${dir}/Résumés/b.txt`, 'b');
                const folder = (await at(`${dir}/Résumés`))!;
                const respelled: Array<[string, string]> = [
                    [a.uuid, `${dir}/Resumes/a.txt`],
                ];
                if (folderStale) respelled.push([folder.uuid, `${dir}/Resumes`]);
                for (const [uuid, path] of respelled) {
                    await server.clients.db.write(
                        'UPDATE fsentries SET path = ? WHERE uuid = ?',
                        [path, uuid],
                    );
                }
                await server.clients.redis.flushall();

                const stale = (await server.stores.fsEntry.getEntryByPath(
                    `${dir}/Resumes/a.txt`,
                ))!;
                expect(stale.uuid).toBe(a.uuid);
                const error = await caught(() =>
                    runWithContext({ actor }, () =>
                        fs.rename(userId, stale, 'b.txt'),
                    ),
                );
                expect(error.statusCode).toBe(409);
                const kept = (await at(`${dir}/Résumés/b.txt`))!;
                expect(kept.uuid).toBe(b.uuid);
                expect(await readBack(kept)).toBe('b');
                expect(await fs.listDirectory(folder.uuid)).toHaveLength(2);
            },
        );

        describe('over WebDAV', () => {
            const dav = async (
                method: 'mkcol' | 'copy' | 'move',
                path: string,
                headers: Record<string, string> = {},
            ): Promise<number> => {
                const controller = server.controllers.webdav as unknown as Record<
                    string,
                    (req: unknown, res: unknown) => Promise<void>
                >;
                let status = 200;
                const res = {
                    headersSent: false,
                    once: () => res,
                    emit: () => true,
                    status: (code: number) => {
                        status = code;
                        return res;
                    },
                    set: () => res,
                    setHeader: () => res,
                    send: () => res,
                    end: () => res,
                    json: () => res,
                };
                const req = {
                    method: method.toUpperCase(),
                    path,
                    headers: { host: 'dav.test', ...headers },
                    query: {},
                    body: {},
                    socket: {},
                    actor,
                };
                await runWithContext({ actor }, () =>
                    controller[method]!.call(server.controllers.webdav, req, res),
                );
                return status;
            };

            it('answers MKCOL on a folded name with 405, as for an existing one', async () => {
                const dir = await freshDir();
                await fs.mkdir(userId, { path: `${dir}/📁 Work` });
                expect(await dav('mkcol', `${dir}/📂 Work`)).toBe(405);
                expect(await names(dir)).toEqual(['📁 Work']);
            });

            it('answers COPY and MOVE onto a folded name with Overwrite: F with 412', async () => {
                const dir = await freshDir();
                await write(`${dir}/😀.txt`, 'grinning');
                await write(`${dir}/source.txt`, 'source');
                for (const method of ['copy', 'move'] as const) {
                    expect(
                        await dav(method, `${dir}/source.txt`, {
                            destination: encodeURI(`${dir}/😁.txt`),
                            overwrite: 'F',
                        }),
                    ).toBe(412);
                }
                expect(await names(dir)).toEqual(['source.txt', '😀.txt']);
            });
        });
    },
);
