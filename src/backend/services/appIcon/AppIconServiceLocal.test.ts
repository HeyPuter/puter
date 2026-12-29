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

import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SYSTEM_ACTOR_UUID } from '../../core/actor.js';
import type { PuterServer } from '../../server.js';
import type { IConfig } from '../../types.js';
import { setupTestServer } from '../../testUtil.js';
import type { AppIconService } from './AppIconService.js';

// Own file (own in-process caches) so the admin lookup genuinely misses —
// a server booted alongside one that provisioned an admin would read it
// back out of the shared user cache.
let server: PuterServer;

beforeAll(async () => {
    server = await setupTestServer();
}, 60_000);

afterAll(async () => {
    await server?.shutdown();
}, 60_000);

describe('AppIconService — without an admin user', () => {
    it('sets up the icons site and writes icons as the system user', async () => {
        expect(await server.stores.user.getByUsername('admin')).toBeNull();
        await server.services.appIcon.ensureIconsDirectory();
        const systemUser =
            await server.stores.user.getByUuid(SYSTEM_ACTOR_UUID);
        expect(
            (await server.stores.subdomain.getBySubdomain('puter-app-icons'))
                ?.user_id,
        ).toBe(systemUser!.id);

        const uid = `app-${uuidv4()}`;
        await server.clients.event.emitAndWait(
            'app.new-icon',
            {
                app_uid: uid,
                data_url:
                    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=',
            },
            {},
        );
        expect(
            (
                await server.stores.fsEntry.getEntryByPath(
                    `/system/app_icons/${uid}.png`,
                )
            )?.userId,
        ).toBe(systemUser!.id);
    });
});

// -- URL helpers and the icon pipeline (sqlite) ------------------------

const PNG_2X2_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=';
const PNG_DATA_URL = `data:image/png;base64,${PNG_2X2_BASE64}`;
const ICONS_PATH = '/system/app_icons';

describe('AppIconService', () => {
    let server: PuterServer;
    let appIcon: AppIconService;

    beforeAll(async () => {
        server = await setupTestServer({
            no_default_user: false,
            api_base_url: 'http://api.puter.localhost:4100',
        } as unknown as IConfig);
        appIcon = server.services.appIcon as unknown as AppIconService;
    }, 60_000);

    afterAll(async () => {
        await server?.shutdown();
    }, 60_000);

    const makeApp = async (icon?: string) => {
        const name = `icon-${uuidv4()}`;
        return (
            server.stores.app.create as unknown as (
                f: Record<string, unknown>,
                o: { ownerUserId: number },
            ) => Promise<{ id: number; uid: string; icon?: string }>
        )(
            {
                name,
                title: 'Icon test',
                index_url: `https://${name}.test/`,
                ...(icon ? { icon } : {}),
            },
            { ownerUserId: 1 },
        );
    };

    it('resolves no redirect without a hosting domain', async () => {
        const cfg = (appIcon as unknown as { config: Record<string, unknown> })
            .config;
        const primary = cfg.static_hosting_domain;
        const alt = cfg.static_hosting_domain_alt;
        cfg.static_hosting_domain = undefined;
        cfg.static_hosting_domain_alt = undefined;
        try {
            expect(
                await appIcon.resolveIconRedirectUrl('app-abc', 32),
            ).toBeNull();
        } finally {
            cfg.static_hosting_domain = primary;
            cfg.static_hosting_domain_alt = alt;
        }
    });

    describe('resolveIconRedirectUrl', () => {
        it('returns null when neither the sized nor the original file exists', async () => {
            expect(
                await appIcon.resolveIconRedirectUrl(`app-${uuidv4()}`, 64),
            ).toBeNull();
        });

        it('prefers the sized variant, and falls back to the original', async () => {
            const app = await makeApp();
            await server.clients.event.emitAndWait(
                'app.new-icon',
                { app_uid: app.uid, data_url: PNG_DATA_URL },
                {},
            );

            expect(await appIcon.resolveIconRedirectUrl(app.uid, 64)).toBe(
                `http://puter-app-icons.site.puter.localhost/${app.uid}-64.png`,
            );

            // No 999px variant is generated — fall back to the original.
            expect(await appIcon.resolveIconRedirectUrl(app.uid, 999)).toBe(
                `http://puter-app-icons.site.puter.localhost/${app.uid}.png`,
            );
        });
        it('probes a missing original by path alone, without the legacy lineage walk', async () => {
            await appIcon.ensureIconsDirectory();
            const systemUser =
                await server.stores.user.getByUuid(SYSTEM_ACTOR_UUID);
            const uid = `app-${uuidv4()}`;
            const png = Buffer.from(PNG_2X2_BASE64, 'base64');
            await server.services.fs.write(systemUser!.id, {
                fileMetadata: {
                    path: `${ICONS_PATH}/${uid}-64.png`,
                    size: png.byteLength,
                    contentType: 'image/png',
                },
                fileContent: png,
            });

            const read = vi.spyOn(server.clients.db, 'read');
            try {
                expect(await appIcon.resolveIconRedirectUrl(uid, 64)).toBe(
                    `http://puter-app-icons.site.puter.localhost/${uid}-64.png`,
                );
                // The original probe may still be running after the answer.
                await new Promise((resolve) => setTimeout(resolve, 50));
                expect(
                    read.mock.calls.filter(([sql]) =>
                        String(sql).includes('WITH RECURSIVE'),
                    ),
                ).toEqual([]);
            } finally {
                read.mockRestore();
            }
        });

        describe('when the probes fail', () => {
            const store = () => server.stores.fsEntry;

            /**
             * Answer each probe after its own delay, failing the listed ones.
             * Patched by hand: a `vi.spyOn` spy subscribes to the promise it
             * returns, which would hide a rejection nothing else awaits.
             */
            const probeWith = async (
                answers: {
                    sized: { ms: number; fail?: boolean; found?: boolean };
                    original: { ms: number; fail?: boolean; found?: boolean };
                },
                run: () => Promise<unknown>,
            ) => {
                const unhandled: unknown[] = [];
                const onUnhandled = (reason: unknown) => unhandled.push(reason);
                process.on('unhandledRejection', onUnhandled);
                const target = store() as unknown as Record<string, unknown>;
                target.getEntryByPath = async (path: string) => {
                    const answer = /-\d+\.png$/.test(path)
                        ? answers.sized
                        : answers.original;
                    await new Promise((resolve) =>
                        setTimeout(resolve, answer.ms),
                    );
                    if (answer.fail) throw new Error(`${path} probe failed`);
                    return answer.found ? { path } : null;
                };
                try {
                    let outcome: unknown;
                    try {
                        outcome = { url: await run() };
                    } catch (error) {
                        outcome = { error: (error as Error).message };
                    }
                    await new Promise((resolve) => setTimeout(resolve, 30));
                    expect(unhandled).toEqual([]);
                    return outcome;
                } finally {
                    delete target.getEntryByPath;
                    process.off('unhandledRejection', onUnhandled);
                }
            };

            const uid = 'app-probe';
            const sizedError = `/system/app_icons/${uid}-64.png probe failed`;

            it("rethrows the sized probe's failure ahead of a faster original", async () => {
                for (const original of [
                    { ms: 0, fail: true },
                    { ms: 0, found: true },
                ]) {
                    expect(
                        await probeWith(
                            { sized: { ms: 15, fail: true }, original },
                            () => appIcon.resolveIconRedirectUrl(uid, 64),
                        ),
                    ).toEqual({ error: sizedError });
                }
            });

            it('starts both probes before either answers', async () => {
                const events: string[] = [];
                const target = store() as unknown as Record<string, unknown>;
                target.getEntryByPath = async (path: string) => {
                    const label = /-\d+\.png$/.test(path)
                        ? 'sized'
                        : 'original';
                    events.push(`${label}:start`);
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    events.push(`${label}:end`);
                    return null;
                };
                try {
                    await appIcon.resolveIconRedirectUrl(uid, 64);
                } finally {
                    delete target.getEntryByPath;
                }
                expect(events.slice(0, 2)).toEqual([
                    'sized:start',
                    'original:start',
                ]);
            });

            it('answers with the sized icon whatever the original probe does', async () => {
                expect(
                    await probeWith(
                        {
                            sized: { ms: 15, found: true },
                            original: { ms: 0, fail: true },
                        },
                        () => appIcon.resolveIconRedirectUrl(uid, 64),
                    ),
                ).toEqual({
                    url: `http://puter-app-icons.site.puter.localhost/${uid}-64.png`,
                });
            });

            it("rethrows the original probe's failure when there is no sized icon", async () => {
                expect(
                    await probeWith(
                        { sized: { ms: 0 }, original: { ms: 15, fail: true } },
                        () => appIcon.resolveIconRedirectUrl(uid, 64),
                    ),
                ).toEqual({
                    error: `/system/app_icons/${uid}.png probe failed`,
                });
            });
        });
    });

    describe('icon pipeline', () => {
        it('writes the original plus every standard size and rewrites the icon column', async () => {
            const app = await makeApp(PNG_DATA_URL);
            const migrated: unknown[] = [];
            const onChanged = (_k: string, data: unknown) => {
                const d = data as { app_uid?: string; action?: string };
                if (d?.app_uid === app.uid && d.action === 'icon-migrated') {
                    migrated.push(d);
                }
            };
            server.clients.event.on('app.changed', onChanged);

            await server.clients.event.emitAndWait(
                'app.new-icon',
                { appUid: app.uid, dataUrl: PNG_DATA_URL },
                {},
            );

            for (const size of [16, 32, 64, 128, 256, 512]) {
                const entry = await server.stores.fsEntry.getEntryByPath(
                    `${ICONS_PATH}/${app.uid}-${size}.png`,
                );
                expect(entry, `missing ${size}px icon`).toBeTruthy();
            }
            expect(
                await server.stores.fsEntry.getEntryByPath(
                    `${ICONS_PATH}/${app.uid}.png`,
                ),
            ).toBeTruthy();

            // The DB icon column no longer carries the base64 payload.
            const fresh = await server.stores.app.getByUid(app.uid);
            expect(fresh?.icon).toBe(
                `http://api.puter.localhost:4100/app-icon/${app.uid}`,
            );
            await vi.waitFor(() => expect(migrated).toHaveLength(1));
            server.clients.event.off('app.changed', onChanged);
        });

        it.each([
            // [width, height, original, 512 px variant]
            [3000, 1500, [1024, 512], [512, 256]],
            [10, 3000, [3, 1024], [2, 512]],
            [48, 48, [48, 48], [512, 512]],
        ])(
            'bounds the stored icons for a %sx%s image',
            async (width, height, original, sized) => {
                const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="red"/></svg>`;
                const app = await makeApp();
                await server.clients.event.emitAndWait(
                    'app.new-icon',
                    {
                        appUid: app.uid,
                        dataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
                    },
                    {},
                );

                const dimensions = async (filename: string) => {
                    const entry = await server.stores.fsEntry.getEntryByPath(
                        `${ICONS_PATH}/${filename}`,
                    );
                    const { body } = await server.services.fs.readContent(
                        entry!,
                    );
                    const png = Buffer.concat(await body.toArray());
                    // IHDR holds the size right after the PNG signature.
                    return [png.readUInt32BE(16), png.readUInt32BE(20)];
                };
                expect(await dimensions(`${app.uid}.png`)).toEqual(original);
                expect(await dimensions(`${app.uid}-512.png`)).toEqual(sized);
            },
        );

        it('stores nothing for an image over the pixel limit', async () => {
            const svg =
                '<svg xmlns="http://www.w3.org/2000/svg" width="9000" height="9000"/>';
            const app = await makeApp();
            const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
            try {
                await server.clients.event.emitAndWait(
                    'app.new-icon',
                    {
                        appUid: app.uid,
                        dataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
                    },
                    {},
                );
            } finally {
                warn.mockRestore();
            }
            expect(
                await server.stores.fsEntry.getEntryByPath(
                    `${ICONS_PATH}/${app.uid}.png`,
                ),
            ).toBeNull();
        });

        it('lazily migrates an app whose icon was written as a data URL elsewhere', async () => {
            const app = await makeApp(PNG_DATA_URL);
            await server.clients.event.emitAndWait(
                'app.changed',
                { app_uid: app.uid, action: 'updated' },
                {},
            );
            const fresh = await server.stores.app.getByUid(app.uid);
            expect(fresh?.icon).toBe(
                `http://api.puter.localhost:4100/app-icon/${app.uid}`,
            );
        });

        it('does not re-enter on its own icon-migrated notice', async () => {
            const app = await makeApp(PNG_DATA_URL);
            await server.clients.event.emitAndWait(
                'app.changed',
                { app_uid: app.uid, action: 'icon-migrated' },
                {},
            );
            const fresh = await server.stores.app.getByUid(app.uid);
            expect(fresh?.icon).toBe(PNG_DATA_URL);
        });

        it('ignores a change notice with no app and an app whose icon is a URL', async () => {
            const app = await makeApp('https://cdn.example/icon.png');
            await server.clients.event.emitAndWait('app.changed', {}, {});
            await server.clients.event.emitAndWait(
                'app.changed',
                { app_uid: app.uid, action: 'updated' },
                {},
            );
            const fresh = await server.stores.app.getByUid(app.uid);
            expect(fresh?.icon).toBe('https://cdn.example/icon.png');
        });

        it('reads no app row for a deletion or a notice that carries the row', async () => {
            const app = await makeApp(PNG_DATA_URL);
            const getByUid = vi.spyOn(server.stores.app, 'getByUid');
            try {
                await server.clients.event.emitAndWait(
                    'app.changed',
                    { app_uid: app.uid, action: 'deleted', old_app: app },
                    {},
                );
                await server.clients.event.emitAndWait(
                    'app.changed',
                    {
                        app_uid: app.uid,
                        action: 'updated',
                        app: { ...app, icon: 'https://cdn.example/icon.png' },
                    },
                    {},
                );
                expect(getByUid).not.toHaveBeenCalled();
            } finally {
                getByUid.mockRestore();
            }
            const fresh = await server.stores.app.getByUid(app.uid);
            expect(fresh?.icon).toBe(PNG_DATA_URL);
        });

        it('migrates a data URL icon carried on the notice', async () => {
            const app = await makeApp(PNG_DATA_URL);
            await server.clients.event.emitAndWait(
                'app.changed',
                { app_uid: app.uid, action: 'updated', app },
                {},
            );
            const fresh = await server.stores.app.getByUid(app.uid);
            expect(fresh?.icon).toBe(
                `http://api.puter.localhost:4100/app-icon/${app.uid}`,
            );
        });

        it('skips a payload with no uid, no data, an unparsable data URL, or empty bytes', async () => {
            const app = await makeApp();
            const before = await server.stores.app.getByUid(app.uid);
            for (const payload of [
                { app_uid: app.uid },
                { data_url: PNG_DATA_URL },
                { app_uid: app.uid, data_url: 'data-url-with-no-comma' },
                { app_uid: app.uid, data_url: 'data:image/png;base64,' },
            ]) {
                await server.clients.event.emitAndWait(
                    'app.new-icon',
                    payload,
                    {},
                );
            }
            expect(
                await server.stores.fsEntry.getEntryByPath(
                    `${ICONS_PATH}/${app.uid}.png`,
                ),
            ).toBeNull();
            expect((await server.stores.app.getByUid(app.uid))?.icon).toBe(
                before?.icon ?? null,
            );
        });

        // The pipeline's own icon-column rewrite, once per run; other writes
        // (file entries, a direct store update of the icon) don't match.
        const isIconMigration = (sql: unknown) =>
            String(sql).includes("`icon` LIKE 'data:%'");
        const iconWriteCount = (calls: unknown[][]) =>
            calls.filter(([sql]) => isIconMigration(sql)).length;

        const readIconFile = async (filename: string) => {
            const entry = await server.stores.fsEntry.getEntryByPath(
                `${ICONS_PATH}/${filename}`,
            );
            if (!entry) throw new Error(`missing ${filename}`);
            const { body } = await server.services.fs.readContent(entry);
            const chunks: Buffer[] = [];
            for await (const chunk of body) chunks.push(Buffer.from(chunk));
            return Buffer.concat(chunks);
        };

        it('runs a burst of concurrent new-icon reads for one app once', async () => {
            const app = await makeApp();
            const writeSpy = vi.spyOn(server.clients.db, 'write');
            try {
                await Promise.all(
                    Array.from({ length: 5 }, () =>
                        server.clients.event.emitAndWait(
                            'app.new-icon',
                            { app_uid: app.uid, data_url: PNG_DATA_URL },
                            {},
                        ),
                    ),
                );
                expect(iconWriteCount(writeSpy.mock.calls)).toBe(1);
            } finally {
                writeSpy.mockRestore();
            }
        });

        it('queues one follow-up run for writes that land mid-run, using the newest icon', async () => {
            const sharp = (await import('sharp')).default;
            const solidIcon = async (size: number, background: string) => {
                const png = await sharp({
                    create: {
                        width: size,
                        height: size,
                        channels: 4,
                        background,
                    },
                })
                    .png()
                    .toBuffer();
                return `data:image/png;base64,${png.toString('base64')}`;
            };
            const writtenIcons = [
                await solidIcon(3, '#ff0000'),
                await solidIcon(4, '#00ff00'),
                await solidIcon(5, '#0000ff'),
            ];
            const newest = Buffer.from(
                writtenIcons[writtenIcons.length - 1].split(',')[1],
                'base64',
            );
            const app = await makeApp(PNG_DATA_URL);

            // Hold the first run at its icon-column rewrite so every write
            // below arrives while it is still in flight.
            let release = () => {};
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            let reached = () => {};
            const atGate = new Promise<void>((resolve) => {
                reached = resolve;
            });
            let gated = false;
            const realWrite = server.clients.db.write.bind(server.clients.db);
            const writeSpy = vi
                .spyOn(server.clients.db, 'write')
                .mockImplementation(async (sql: string, params?: unknown[]) => {
                    if (isIconMigration(sql) && !gated) {
                        gated = true;
                        reached();
                        await gate;
                    }
                    return realWrite(sql, params);
                });
            const getByUid = vi.spyOn(server.stores.app, 'getByUid');
            try {
                const readRun = server.clients.event.emitAndWait(
                    'app.new-icon',
                    { app_uid: app.uid, data_url: PNG_DATA_URL },
                    {},
                );
                await atGate;

                for (const icon of writtenIcons) {
                    await server.stores.app.update(app.id, { icon });
                    const seen = getByUid.mock.results.length;
                    server.clients.event.emit(
                        'app.changed',
                        { app_uid: app.uid, action: 'updated' },
                        {},
                    );
                    // The handler reads the column, then hands that icon to
                    // the scheduler on its next turn.
                    await Promise.all(
                        getByUid.mock.results.slice(seen).map((r) => r.value),
                    );
                    await new Promise((resolve) => setImmediate(resolve));
                }

                release();
                await readRun;

                expect(iconWriteCount(writeSpy.mock.calls)).toBe(2);
                expect((await server.stores.app.getByUid(app.uid))?.icon).toBe(
                    `http://api.puter.localhost:4100/app-icon/${app.uid}`,
                );
                expect(await readIconFile(`${app.uid}.png`)).toEqual(
                    await sharp(newest).png().toBuffer(),
                );
                expect(await readIconFile(`${app.uid}-64.png`)).toEqual(
                    await sharp(newest).resize(64).png().toBuffer(),
                );
            } finally {
                release();
                writeSpy.mockRestore();
                getByUid.mockRestore();
            }
        });

        it('skips a second new-icon run for the same app inside the cooldown window', async () => {
            const app = await makeApp();
            const writeSpy = vi.spyOn(server.clients.db, 'write');
            try {
                await server.clients.event.emitAndWait(
                    'app.new-icon',
                    { app_uid: app.uid, data_url: PNG_DATA_URL },
                    {},
                );
                expect(iconWriteCount(writeSpy.mock.calls)).toBe(1);

                await server.clients.event.emitAndWait(
                    'app.new-icon',
                    { app_uid: app.uid, data_url: PNG_DATA_URL },
                    {},
                );
                // Still inside the cooldown window — no second attempt.
                expect(iconWriteCount(writeSpy.mock.calls)).toBe(1);
            } finally {
                writeSpy.mockRestore();
            }
        });

        it('logs a corrupt-icon failure once, not once per read that retries it', async () => {
            const app = await makeApp();
            const corruptPng = `data:image/png;base64,${Buffer.concat([
                // Real PNG signature so it passes magic-byte sniffing
                // upstream; sharp still rejects it as a truncated file.
                Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
                Buffer.from('not a real png chunk stream'),
            ]).toString('base64')}`;
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                await server.clients.event.emitAndWait(
                    'app.new-icon',
                    { app_uid: app.uid, data_url: corruptPng },
                    {},
                );
                await server.clients.event.emitAndWait(
                    'app.new-icon',
                    { app_uid: app.uid, data_url: corruptPng },
                    {},
                );
                const failures = warn.mock.calls.filter(
                    ([msg]) => msg === '[app-icon] icon processing failed',
                );
                expect(failures).toHaveLength(1);
            } finally {
                warn.mockRestore();
            }
        });

        it('lets a write-triggered re-migration run even inside the read cooldown', async () => {
            const app = await makeApp(PNG_DATA_URL);
            await server.clients.event.emitAndWait(
                'app.new-icon',
                { app_uid: app.uid, data_url: PNG_DATA_URL },
                {},
            );
            const endpointUrl = `http://api.puter.localhost:4100/app-icon/${app.uid}`;
            expect((await server.stores.app.getByUid(app.uid))?.icon).toBe(
                endpointUrl,
            );

            // Owner re-sets the icon directly (not through the pipeline),
            // landing a data URL back in the column while this uid is still
            // inside its read cooldown from the run above.
            await server.stores.app.update(app.id, { icon: PNG_DATA_URL });
            await server.clients.event.emitAndWait(
                'app.changed',
                { app_uid: app.uid, action: 'updated' },
                {},
            );

            expect((await server.stores.app.getByUid(app.uid))?.icon).toBe(
                endpointUrl,
            );
        });

        it('logs and swallows a failure inside the pipeline', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const app = await makeApp();
            const realWrite = server.clients.db.write.bind(server.clients.db);
            const writeSpy = vi
                .spyOn(server.clients.db, 'write')
                .mockImplementation(async (sql: string, params?: unknown[]) => {
                    if (String(sql).includes('UPDATE `apps` SET `icon`')) {
                        throw new Error('db unavailable');
                    }
                    return realWrite(sql, params);
                });
            try {
                await expect(
                    server.clients.event.emitAndWait(
                        'app.new-icon',
                        { app_uid: app.uid, data_url: PNG_DATA_URL },
                        {},
                    ),
                ).resolves.not.toThrow();
                expect(warn).toHaveBeenCalledWith(
                    '[app-icon] icon processing failed',
                    expect.anything(),
                );
            } finally {
                writeSpy.mockRestore();
                warn.mockRestore();
            }
        });
    });

    describe('removal', () => {
        const iconFiles = async (uid: string) => {
            const dir = await server.stores.fsEntry.getEntryByPath(ICONS_PATH);
            const files = await server.stores.fsEntry.listChildren(dir!.uuid);
            return files.filter((entry) => entry.name.startsWith(uid));
        };

        const appWithIcons = async () => {
            const app = await makeApp();
            await server.clients.event.emitAndWait(
                'app.new-icon',
                { app_uid: app.uid, data_url: PNG_DATA_URL },
                {},
            );
            expect((await iconFiles(app.uid)).length).toBeGreaterThan(1);
            return app;
        };

        it("removes a deleted app's original and sized icons, and no other app's", async () => {
            const [app, other] = [await appWithIcons(), await appWithIcons()];
            await server.clients.event.emitAndWait(
                'app.changed',
                { app_uid: app.uid, action: 'deleted', old_app: app },
                {},
            );
            expect(await iconFiles(app.uid)).toEqual([]);
            expect((await iconFiles(other.uid)).length).toBeGreaterThan(1);
        });

        it('waits for icons still being written', async () => {
            const app = await makeApp();
            const written = server.clients.event.emitAndWait(
                'app.new-icon',
                { app_uid: app.uid, data_url: PNG_DATA_URL },
                {},
            );
            await server.clients.event.emitAndWait(
                'app.changed',
                { app_uid: app.uid, action: 'deleted', old_app: app },
                {},
            );
            await written;
            expect(await iconFiles(app.uid)).toEqual([]);
        });

        it('keeps the icons of an app merged into another', async () => {
            const app = await appWithIcons();
            await server.clients.event.emitAndWait(
                'app.changed',
                {
                    app_uid: app.uid,
                    action: 'deleted',
                    old_app: app,
                    merged_into: `app-${uuidv4()}`,
                },
                {},
            );
            expect((await iconFiles(app.uid)).length).toBeGreaterThan(1);
        });

        it("removes the icons of a deleted account's apps", async () => {
            const [a, b] = [await appWithIcons(), await appWithIcons()];
            await server.clients.event.emitAndWait(
                'user.delete',
                { user_id: 1, appUids: [a.uid, b.uid] },
                {},
            );
            expect(await iconFiles(a.uid)).toEqual([]);
            expect(await iconFiles(b.uid)).toEqual([]);
        });
    });
});
