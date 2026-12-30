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

import { describe, expect, it } from 'vitest';
import type { IConfig } from '../../types.js';
import {
    nameWithEnding,
    parseUpload,
    parseUploadLinkRequest,
    storedFileName,
    storedFileType,
    uploadLinkDefaults,
    uploadPartSize,
    uploadSeconds,
} from './uploadLink.js';

const DAY = 24 * 60 * 60 * 1000;
const GB = 1024 ** 3;

describe('what an owner asks for', () => {
    const now = Date.UTC(2030, 0, 1);
    const on = { fileLibrary: { uploadLinks: true } } as IConfig;
    const recipient = { anyone: true, requireAccount: false };
    const ask = (input: Record<string, unknown> = {}, config = on) =>
        parseUploadLinkRequest(config, 1, { recipient, ...input }, now);

    it('is what the call names, and a new link has the defaults', () => {
        expect(ask()).toEqual({ changes: {}, rotate: false });
        expect(ask({ maxFiles: 7, title: null, rotate: true })).toEqual({
            changes: { maxFiles: 7, title: null },
            rotate: true,
        });
        expect(uploadLinkDefaults(now)).toEqual({
            expiresAt: now + 14 * DAY,
            title: null,
            maxFileSize: GB,
            maxFiles: 100,
            maxTotalSize: 10 * GB,
        });
    });

    it('has a title without what shows as nothing', () => {
        expect(ask({ title: ' a\u202e\n\tb\u200b ' }).changes.title).toBe(
            'a b',
        );
        expect(ask({ title: '\u200b' }).changes.title).toBeNull();
    });

    it.each([
        ['title', 7],
        ['title', 'x'.repeat(101)],
        ['expiresAt', null],
        ['expiresAt', now],
        ['expiresAt', now + 90 * DAY + 1],
        ['maxFileSize', 5 * GB + 1],
        ['maxFiles', 0],
        ['maxFiles', 1.5],
        ['maxFiles', '5'],
        ['maxFiles', null],
        ['maxTotalSize', 100 * GB + 1],
        ['rotate', 'yes'],
    ])('refuses %s = %j', (name, value) => {
        expect(() => ask({ [name]: value })).toThrow(
            expect.objectContaining({ legacyCode: 'bad_request' }),
        );
    });

    it('takes the largest of each', () => {
        const most = {
            expiresAt: now + 90 * DAY,
            maxFileSize: 5 * GB,
            maxFiles: 10_000,
            maxTotalSize: 100 * GB,
        };
        expect(ask(most).changes).toEqual(most);
    });

    it('is a link that needs no account, where those are on', () => {
        expect(() => ask({ recipient: { anyone: true } })).toThrow(
            expect.objectContaining({ legacyCode: 'invalid_mode' }),
        );
        expect(() => ask({}, {} as IConfig)).toThrow(
            expect.objectContaining({ legacyCode: 'not_enabled' }),
        );
    });
});

describe('storedFileName', () => {
    it.each([
        ['IMG 0001.JPG', 'IMG 0001.JPG'],
        ['été.txt', 'e\u0301te\u0301.txt'],
        ['照片.png', '照片.png'],
        ['passwd', '../../etc/passwd'],
        ['a.txt', 'C:\\Users\\me\\a.txt'],
        ['htaccess', '.htaccess'],
        ['env', '. . env. . '],
        // Text that would read backwards, or hide its real ending.
        ['invoicefdp.exe', 'invoice\u202efdp.exe'],
        ['a.pdf.exe', 'a.pdf\u200b.exe'],
        ['ab.txt', 'a\u0000\n\u2028\ufeff\u3164\u{e0041}b.txt'],
        ['Screenshot 9.41 PM.png', 'Screenshot 9.41\u202fPM.png'],
        ['a.txt', 'a\ud800.txt'],
        ['file', ''],
        ['file', '...'],
        ['file', 'folder/'],
        ['file', '\u200b\u202e'],
    ])('is %j for %j', (stored, given) => {
        expect(storedFileName(given)).toBe(stored);
    });

    it('fits 255 bytes with an ending, keeps the extension and cuts no character in two', () => {
        for (const given of [
            `${'é'.repeat(400)}.jpeg`,
            `${'😀'.repeat(400)}.jpeg`,
            `${'x'.repeat(100_000)}.jpeg`,
        ]) {
            const name = storedFileName(given);
            expect(name).toMatch(/^[^\ufffd]+\.jpeg$/u);
            expect(name.isWellFormed()).toBe(true);
            expect(Buffer.byteLength(name)).toBeGreaterThan(230);
            expect(
                Buffer.byteLength(nameWithEnding(name, ' 1234abcd')),
            ).toBeLessThanOrEqual(255);
        }
        const noExtension = storedFileName(`a.${'b'.repeat(300)}`);
        expect(Buffer.byteLength(noExtension)).toBeLessThanOrEqual(243);
    });
});

describe('a name that would start something', () => {
    it.each([
        ['Invoice.pdf.app.txt', 'Invoice.pdf.app'],
        ['Invoice.pdf.APP.txt', 'Invoice.pdf.APP'],
        ['site.WebLink.txt', 'site.WebLink'],
        ['a.app.txt', 'a.app. . '],
        ['a.app.txt', 'a.app\u00a0\u3000.'],
        ['a.app.txt', 'a.a\u200bp\ufeffp\u202e'],
        ['a.weblink.txt', 'a.web\u2060li\u0000nk\u3164'],
        // The Kelvin sign is a K.
        ['a.weblinK.txt', 'a.weblin\u212a'],
        ['x.app.txt', '/tmp/x.app'],
        // These start nothing.
        ['app', '.app'],
        ['weblink', '..weblink'],
        ['myapp', 'myapp'],
        ['a.app.zip', 'a.app.zip'],
        ['a.apps', 'a.apps'],
    ])('is stored as %j for %j', (stored, given) => {
        expect(storedFileName(given)).toBe(stored);
    });

    it('is told by its last characters, wherever it was cut', () => {
        for (const ending of ['.app', '.APP', '.weblink']) {
            for (let length = 225; length < 260; length++) {
                for (const after of ['', 'b'.repeat(300)]) {
                    const name = storedFileName(
                        `${'x'.repeat(length)}${ending}${after}`,
                    );
                    expect(name).not.toMatch(/\.(app|weblink)$/i);
                    const numbered = nameWithEnding(name, ' 1234abcd');
                    expect(numbered).not.toMatch(/\.(app|weblink)$/i);
                    expect(Buffer.byteLength(numbered)).toBeLessThanOrEqual(
                        255,
                    );
                }
            }
        }
    });
});

it('puts an ending before the extension', () => {
    expect(nameWithEnding('a.tar.gz', ' (1)')).toBe('a.tar (1).gz');
    expect(nameWithEnding('README', ' (1)')).toBe('README (1)');
});

it('takes a type from the name, and none that a browser would run', () => {
    expect(storedFileType('a.JPG')).toBe('image/jpeg');
    expect(storedFileType('a.docx')).toMatch(/wordprocessingml/);
    for (const name of [
        'a.html',
        'a.htm',
        'a.xhtml',
        'a.svg',
        'a.xml',
        'a.xsl',
        'a.mht',
        'a.unknown',
        'a',
    ]) {
        expect(storedFileType(name), name).toBe('application/octet-stream');
    }
});

it('needs a name and a whole number of bytes', () => {
    expect(parseUpload({ name: 'a/b.txt', size: 1, type: 'x' })).toEqual({
        name: 'b.txt',
        size: 1,
    });
    for (const wrong of [
        undefined,
        null,
        [],
        { name: 'a' },
        { size: 1 },
        { name: 'a', size: 0 },
        { name: 'a', size: -1 },
        { name: 'a', size: NaN },
        { name: 'a', size: '1' },
        { name: ['a'], size: 1 },
    ]) {
        expect(() => parseUpload(wrong)).toThrow();
    }
});

it('has parts of 10 MiB, and larger ones where that would make over 100', () => {
    const MB = 1024 ** 2;
    expect(uploadPartSize(1)).toBe(10 * MB);
    expect(uploadPartSize(1000 * MB)).toBe(10 * MB);
    expect(uploadPartSize(1000 * MB + 1)).toBe(11 * MB);
    for (const size of [1200 * MB, 3 * GB + 7, 5 * GB]) {
        const partSize = uploadPartSize(size);
        expect(partSize % MB).toBe(0);
        expect(Math.ceil(size / partSize)).toBeLessThanOrEqual(100);
    }
});

it('gives a large file longer, up to what an address can last', () => {
    expect(uploadSeconds(1)).toBe(15 * 60 + 1);
    expect(uploadSeconds(600 * 1024 ** 2)).toBe(25 * 60);
    expect(uploadSeconds(5 * 1024 ** 3)).toBe(60 * 60);
});
