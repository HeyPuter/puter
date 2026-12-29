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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PuterServer } from './server.ts';
import { setupTestServer } from './testUtil.ts';

const loadedKey = '__disabledExtensionsTestLoaded';
const loaded = (): string[] =>
    (globalThis as unknown as Record<string, string[]>)[loadedKey];

describe('disabledExtensions', () => {
    let dir: string;
    let server: PuterServer | undefined;

    beforeEach(() => {
        (globalThis as unknown as Record<string, string[]>)[loadedKey] = [];
        dir = mkdtempSync(path.join(tmpdir(), 'puter-ext-'));
        const source = (name: string) =>
            `globalThis.${loadedKey}.push('${name}');\n`;
        writeFileSync(path.join(dir, 'mail.mjs'), source('mail'));
        writeFileSync(path.join(dir, 'mailWatch.mjs'), source('mailWatch'));
        mkdirSync(path.join(dir, 'folder'));
        writeFileSync(path.join(dir, 'folder/index.mjs'), source('folder'));
        mkdirSync(path.join(dir, 'dataOnly'));
    });

    afterEach(async () => {
        await server?.shutdown();
        server = undefined;
        vi.restoreAllMocks();
        rmSync(dir, { recursive: true, force: true });
    });

    const boot = async (overrides: Record<string, unknown>) => {
        const warn = vi.spyOn(console, 'warn');
        server = await setupTestServer({
            extensions: [dir],
            ...overrides,
        } as never);
        return warn.mock.calls
            .map(([message]) => String(message))
            .filter((message) => message.startsWith('[extensions]'));
    };

    it('loads everything when unset', async () => {
        expect(await boot({})).toEqual([]);
        expect(loaded().sort()).toEqual(['folder', 'mail', 'mailWatch']);
    });

    it('skips files and folders by exact name and warns about unmatched names', async () => {
        const warnings = await boot({
            disabledExtensions: ['mailWatch', 'folder', 'typo', 'dataOnly'],
        });
        expect(loaded()).toEqual(['mail']);
        expect(warnings).toHaveLength(2);
        expect(warnings[0]).toContain('"typo"');
        expect(warnings[1]).toContain('"dataOnly"');
    });

    it('warns when extensions are skipped in prod', async () => {
        const warnings = await boot({
            env: 'prod',
            // The shipped placeholders are refused outside dev.
            jwt_secret_v2: 'test-jwt-secret',
            url_signature_secret: 'test-url-signature-secret',
            disabledExtensions: ['mail'],
        });
        expect(loaded().sort()).toEqual(['folder', 'mailWatch']);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/WARNING.*prod.*mail/);
    });

    it.each(['mailWatch', { mail: true }, ['mail', 1]])(
        'refuses to boot with %j',
        async (disabledExtensions) => {
            await expect(boot({ disabledExtensions })).rejects.toThrow(
                /`disabledExtensions` must be an array of strings/,
            );
            expect(loaded()).toEqual([]);
        },
    );
});
