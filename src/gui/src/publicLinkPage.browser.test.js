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

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chromium } from '@playwright/test';
import express from 'express';
import webpack from 'webpack';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPublicLinkPage } from '../../backend/util/publicLinkPage.ts';

const guiRoot = fileURLToPath(new URL('../', import.meta.url));
const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
);
const token = 'shared.link-token';

let browser;
let server;
let directory;
let origin;
let context;
let page;
/** Everything the page asked the API for, and anything it did wrong. */
let requests;
let problems;
/** The link behind the fake API: its root, its folders by uid, and whether it is on. */
let link;

const file = (uid, name, type, size = 2048) => ({ uid, name, isDir: false, size, type });
const folder = (uid, name) => ({ uid, name, isDir: true, size: null, type: 'folder' });
const photos = (count, prefix = 'photo') =>
    Array.from({ length: count }, (_, i) => file(`${prefix}-${i}`, `${prefix} ${i}.jpg`, 'image/jpeg'));

// -- What the fake API and its storage know of uploads --

const PART_SIZE = 64 * 1024;
let uploads;
let underway;
let mostUnderway;
const storage = () => `http://storage.puter.localhost:${server.address().port}`;

/** Answers with the next refusal that `link.refusals` has for this kind of request. */
const refused = (kind, res) => {
    const refusal = link.refusals?.[kind]?.shift();
    if ( ! refusal ) return false;
    const [status, code, fields] = refusal;
    res.status(status).json({ code, ...fields });
    return true;
};
const crossOrigin = (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    if ( req.method === 'OPTIONS' ) return res.end();
    next();
};

beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'puter-public-link-'));
    await new Promise((resolve, reject) => {
        const compiler = webpack({
            mode: 'development',
            // The page's policy refuses the eval that development maps use.
            devtool: false,
            entry: { 'public-link': path.join(guiRoot, 'src/publicLinkPage.js') },
            output: { path: directory, filename: '[name].min.js' },
        });
        compiler.run((error, stats) => compiler.close(closeError => {
            if ( error || closeError ) return reject(error || closeError);
            if ( stats.hasErrors() ) return reject(new Error(stats.toString()));
            resolve();
        }));
    });
    const app = express();
    app.use('/dist', express.static(directory));
    app.use('/css', express.static(path.join(guiRoot, 'src/css')));
    app.use('/icons', express.static(path.join(guiRoot, 'src/icons')));
    app.get('/s/:token', (_req, res) => {
        const { html, csp } = renderPublicLinkPage({
            title: 'Puter',
            apiOrigin: `http://api.puter.localhost:${server.address().port}`,
            script: '/dist/public-link.min.js',
            uploadSources: [`${storage()}/bucket/`],
        });
        res.setHeader('Content-Security-Policy', csp);
        res.send(html);
    });
    const api = express.Router();
    api.use(crossOrigin, express.json(), (req, res, next) => {
        requests.push({
            method: req.method, path: req.path, query: req.query, body: req.body,
            cookie: req.headers.cookie, auth: req.headers.authorization,
        });
        if ( link.failing ) return res.status(500).json({ code: 'internal_error' });
        if ( ! link.on ) return res.status(404).json({ code: 'link_not_found' });
        next();
    });
    api.get('/', (_req, res) => res.json({ expiresAt: null, ...link.root }));
    api.get('/items', async (req, res) => {
        await link.held?.[req.query.folder];
        const items = link.folders[req.query.folder ?? link.root.uid];
        if ( ! items ) return res.status(404).json({ code: 'link_not_found' });
        const from = Number(req.query.cursor ?? 0);
        const to = from + Number(req.query.limit);
        res.json({ items: items.slice(from, to), ...(to < items.length ? { cursor: String(to) } : {}) });
    });
    api.get('/preview/:uid', (req, res) => {
        if ( link.withoutPreview?.includes(req.params.uid) ) return res.status(404).json({ code: 'link_not_found' });
        const busyFor = link.busy?.[req.params.uid] ?? 0;
        if ( busyFor > 0 ) {
            link.busy[req.params.uid] = busyFor - 1;
            return res.status(503).json({ code: 'preview_busy' });
        }
        res.type('png').send(PNG);
    });
    api.get('/file/:uid', (req, res) => {
        if ( req.query.download ) res.attachment('original.jpg');
        res.type('png').send(PNG);
    });
    api.post('/uploads', async (req, res) => {
        await link.held?.start;
        if ( refused('start', res) ) return;
        const places = uploads.filter(({ state }) => state === 'open').length;
        if ( req.body.size > link.room || places >= link.places ) return res.status(409).json({ code: 'upload_link_full' });
        const id = `upload-${uploads.length}`;
        const parts = Array.from({ length: Math.ceil(req.body.size / PART_SIZE) }, (_, at) => ({
            partNumber: at + 1, url: `${storage()}/bucket/${id}/${at + 1}?signed=1`,
        }));
        uploads.push({ id, name: req.body.name, size: req.body.size, parts: new Map(), puts: 0, state: 'open' });
        res.json({ uploadId: id, partSize: PART_SIZE, parts, expiresAt: Date.now() + 60_000 });
    });
    api.post('/uploads/:id/complete', async (req, res) => {
        await link.held?.complete;
        if ( refused('complete', res) ) return;
        const upload = uploads.find(({ id }) => id === req.params.id);
        expect(req.body.parts).toEqual([...upload.parts.keys()].sort((a, b) => a - b)
            .map(partNumber => ({ partNumber, etag: `"${upload.id}-${partNumber}"` })));
        upload.state = 'sent';
        // Its answer never arrives, and this is what comes of asking again.
        if ( link.lost ) {
            link.refusals = { complete: link.lost };
            delete link.lost;
            return res.destroy();
        }
        res.json({});
    });
    api.delete('/uploads/:id', async (req, res) => {
        await link.held?.delete;
        const upload = uploads.find(({ id }) => id === req.params.id);
        if ( upload.state !== 'sent' ) upload.state = 'given up';
        res.json({});
    });
    app.use(`/share/public/${token}`, api);
    app.use('/share/public', (_req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.status(404).json({ code: 'link_not_found' });
    });
    app.options('/bucket/:id/:part', crossOrigin);
    app.put('/bucket/:id/:part', crossOrigin, async (req, res) => {
        const upload = uploads.find(({ id }) => id === req.params.id);
        underway.add(req);
        mostUnderway = Math.max(mostUnderway, underway.size);
        res.on('close', () => underway.delete(req));
        await link.held?.part;
        if ( refused('part', res) ) return void req.resume();
        const chunks = [];
        try {
            for await ( const chunk of req ) chunks.push(chunk);
        } catch {
            return;
        }
        upload.puts++;
        upload.parts.set(Number(req.params.part), Buffer.concat(chunks));
        res.setHeader('ETag', `"${upload.id}-${req.params.part}"`);
        res.end();
    });
    server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    origin = `http://puter.localhost:${server.address().port}`;
    browser = await chromium.launch();
}, 60000);

afterAll(async () => {
    await browser?.close();
    if ( server ) await new Promise(resolve => server.close(resolve));
    if ( directory ) await rm(directory, { recursive: true, force: true });
});

const visit = async (options = {}, address = token) => {
    context = await browser.newContext(options);
    page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => problems.push(error.message));
    page.on('console', message => {
        if ( /Content Security Policy/i.test(message.text()) ) problems.push(message.text());
    });
    await page.goto(`${origin}/s/${address}`);
};
const heading = () => page.locator('h1');
const tiles = () => page.locator('.public-link-tile');
const viewer = () => page.locator('dialog[open]');
const viewed = () => page.locator('dialog[open] h2');

beforeEach(() => {
    requests = [];
    problems = [];
    uploads = [];
    underway = new Set();
    mostUnderway = 0;
    link = {
        on: true,
        root: folder('root', 'Harbour series'),
        folders: { root: [folder('sub', 'Selects'), ...photos(3), file('notes', 'notes.pdf', 'application/pdf')], sub: photos(1, 'select') },
    };
});

afterEach(async () => {
    await context?.close();
    expect(problems).toEqual([]);
});

describe('public link page', { timeout: 30000 }, () => {
    it('shows a folder to a visitor with no session, sending nothing but the link', async () => {
        await visit({ storageState: {
            cookies: [{ name: 'session', value: 'secret', domain: 'api.puter.localhost', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
            origins: [{ origin, localStorage: [{ name: 'auth_token_v2', value: 'secret' }] }],
        } });
        await tiles().first().waitFor();
        expect(await heading().textContent()).toBe('Harbour series');
        expect(await page.title()).toBe('Harbour series');
        expect(await page.locator('.public-link-name').allTextContents())
            .toEqual(['Selects', 'photo 0.jpg', 'photo 1.jpg', 'photo 2.jpg', 'notes.pdf']);
        await page.waitForFunction(() =>
            document.querySelectorAll('.public-link-picture img[crossorigin]').length === 3 &&
            [...document.querySelectorAll('.public-link-picture img[crossorigin]')].every(img => img.naturalWidth > 0));
        // Only images are asked for a preview; the rest keep their icon.
        expect(requests.filter(req => req.path.startsWith('/preview/'))).toHaveLength(3);
        expect(await page.locator('.public-link-icon').count()).toBe(2);
        for ( const req of requests ) expect([req.cookie, req.auth]).toEqual([undefined, undefined]);
    });

    it('writes names as text', async () => {
        const name = '<img src=x onerror="document.title=1">.jpg';
        link.root = folder('root', name);
        link.folders.root = [file('odd', name, 'image/jpeg'), folder('sub', name)];
        await visit();
        await tiles().first().waitFor();
        expect(await heading().textContent()).toBe(name);
        expect(await page.locator('.public-link-name').allTextContents()).toEqual([name, name]);
        await tiles().first().click();
        expect(await viewed().textContent()).toBe(name);
        await viewer().getByRole('button', { name: 'Close' }).click();
        await tiles().nth(1).click();
        await page.locator('nav').waitFor();
        expect(await page.locator('nav li').allTextContents()).toEqual([name, name]);
        expect(await page.locator('img[src="x"]').count()).toBe(0);
        expect(await page.title()).toBe(name);
    });

    it('opens a folder and comes back, by its path, the Back button or after a reload', async () => {
        await visit();
        const address = page.url();
        await tiles().first().click();
        await page.locator('nav').waitFor();
        expect(await heading().textContent()).toBe('Selects');
        expect(await page.locator('.public-link-name').allTextContents()).toEqual(['select 0.jpg']);
        expect(page.url()).toBe(address);
        expect(await page.title()).toBe('Selects');

        await page.reload();
        await page.locator('nav').waitFor();
        expect(await heading().textContent()).toBe('Selects');

        await page.goBack();
        await page.locator('nav').waitFor({ state: 'detached' });
        expect(await heading().textContent()).toBe('Harbour series');
        expect(await page.title()).toBe('Harbour series');
        expect(await tiles().count()).toBe(5);

        await tiles().first().click();
        await page.locator('nav').getByRole('button', { name: 'Harbour series' }).click();
        await page.locator('nav').waitFor({ state: 'detached' });
        expect(await tiles().count()).toBe(5);
    });

    it('keeps the path right when another folder is picked before the first one arrives', async () => {
        let release;
        link.folders.root = [folder('sub', 'Selects'), folder('other', 'Outtakes'), ...photos(1)];
        link.folders.other = photos(2, 'outtake');
        link.held = { sub: new Promise(resolve => {
            release = resolve;
        }) };
        await visit();
        await tiles().first().click();
        await page.locator('#public-link[aria-busy]').waitFor();
        // Out of reach while another folder loads.
        expect(await page.locator('.public-link-grid').evaluate(grid => grid.inert)).toBe(true);
        // A click that came just before that.
        await tiles().nth(1).dispatchEvent('click');
        await page.locator('nav').waitFor();
        const path = () => page.locator('nav li').allTextContents();
        expect(await path()).toEqual(['Harbour series', 'Outtakes']);
        release();
        await page.waitForTimeout(200);
        expect(await path()).toEqual(['Harbour series', 'Outtakes']);
        expect(await page.locator('.public-link-name').allTextContents()).toEqual(['outtake 0.jpg', 'outtake 1.jpg']);
        await tiles().first().click();
        expect(await viewed().textContent()).toBe('outtake 0.jpg');
        await page.keyboard.press('Escape');

        await page.goBack();
        await page.locator('nav').waitFor({ state: 'detached' });
        expect(await tiles().count()).toBe(3);
    });

    it('returns to the shared folder when an inner one is gone', async () => {
        await visit();
        await tiles().first().waitFor();
        delete link.folders.sub;
        await tiles().first().click();
        await page.getByRole('status').filter({ hasText: 'no longer available' }).waitFor();
        expect(await heading().textContent()).toBe('Harbour series');
        expect(await tiles().count()).toBe(5);
    });

    it('opens an image larger, and steps through files with the keyboard alone', async () => {
        await visit();
        await tiles().first().waitFor();
        await tiles().nth(1).focus();
        await page.keyboard.press('Enter');
        await viewer().waitFor();
        expect(await viewed().textContent()).toBe('photo 0.jpg');
        expect(await viewer().getByRole('button', { name: 'Previous' }).isDisabled()).toBe(true);
        expect(await viewer().locator('.public-link-stage img').getAttribute('alt')).toBe('photo 0.jpg');

        for ( const name of ['photo 1.jpg', 'photo 2.jpg', 'notes.pdf', 'notes.pdf'] ) {
            await page.keyboard.press('ArrowRight');
            expect(await viewed().textContent()).toBe(name);
        }
        await viewer().getByText('No preview for this file').waitFor();
        await page.keyboard.press('ArrowLeft');
        expect(await viewed().textContent()).toBe('photo 2.jpg');

        await page.keyboard.press('Escape');
        await viewer().waitFor({ state: 'detached' });
        await page.waitForFunction(() => document.activeElement?.textContent === 'photo 2.jpg');
    });

    it('keeps focus in the viewer when a button it was on runs out', async () => {
        await visit();
        await tiles().nth(3).click();
        const next = viewer().getByRole('button', { name: 'Next' });
        await next.click();
        expect(await viewed().textContent()).toBe('notes.pdf');
        expect(await next.isDisabled()).toBe(true);
        await page.keyboard.press('ArrowLeft');
        expect(await viewed().textContent()).toBe('photo 2.jpg');
    });

    it('offers no step in a folder with one file', async () => {
        link.folders.root = photos(1);
        await visit();
        await tiles().first().click();
        for ( const key of ['ArrowLeft', 'ArrowRight'] ) {
            await page.keyboard.press(key);
            for ( const name of ['Previous', 'Next'] ) {
                expect(await viewer().getByRole('button', { name }).isDisabled()).toBe(true);
            }
        }
    });

    it('is in the visitor’s language, and says which', async () => {
        const inLanguage = async (language) => {
            await visit({ storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: 'user_preferences', value: JSON.stringify({ language }) }] }] } });
            await tiles().nth(1).click();
            const said = [await page.locator('html').getAttribute('lang'), await viewer().locator('.public-link-download').textContent()];
            await context.close();
            return said;
        };
        expect(await inLanguage('fr')).toEqual(['fr', 'Télécharger']);
        expect((await inLanguage('zhtw'))[0]).toBe('zh-TW');
        // Not one of ours, so the page stays in English.
        expect(await inLanguage('xx')).toEqual(['en', 'Download']);
    });

    it('falls back to the original, then to an icon, without a preview', async () => {
        link.folders.root = [
            file('jpeg', 'a.jpg', 'image/jpeg'),
            file('raw', 'b.tif', 'image/tiff'),
            file('huge', 'c.jpg', 'image/jpeg', 50 * 1024 * 1024),
        ];
        link.withoutPreview = ['jpeg', 'raw', 'huge'];
        await visit();
        await tiles().first().click();
        await page.waitForFunction(() => document.querySelector('.public-link-stage img')?.naturalWidth > 0);
        expect(await viewer().locator('.public-link-stage img').getAttribute('src')).toMatch(/\/file\/jpeg$/);
        for ( const name of ['b.tif', 'c.jpg'] ) {
            await page.keyboard.press('ArrowRight');
            expect(await viewed().textContent()).toBe(name);
            await viewer().getByText('No preview for this file').waitFor();
        }
        expect(requests.filter(req => req.path.startsWith('/file/')).map(req => req.path)).toEqual(['/file/jpeg']);
    });

    it('asks again for a busy preview, then settles for the icon', async () => {
        link.folders.root = [file('soon', 'soon.tif', 'image/tiff'), file('never', 'never.tif', 'image/tiff')];
        link.busy = { soon: 2, never: Infinity };
        await visit();
        const icons = page.locator('.public-link-icon');
        await icons.nth(1).waitFor();
        await page.waitForFunction(() => document.querySelector('.public-link-picture img[crossorigin]')?.naturalWidth > 0);
        await page.waitForFunction(() => document.querySelectorAll('.public-link-picture img[crossorigin]').length === 1);
        expect(await icons.count()).toBe(1);
        expect(await tiles().nth(1).locator('.public-link-icon').count()).toBe(1);
        const asked = requests.filter(req => req.path === '/preview/never').length;
        await page.waitForTimeout(500);
        expect(requests.filter(req => req.path === '/preview/never')).toHaveLength(asked);
    });

    it('downloads the original', async () => {
        await visit();
        await tiles().nth(1).click();
        const [download] = await Promise.all([
            page.waitForEvent('download'),
            viewer().getByRole('link', { name: 'Download' }).click(),
        ]);
        expect(download.suggestedFilename()).toBe('original.jpg');
        expect(requests.at(-1)).toMatchObject({ path: '/file/photo-0', query: { download: '1' } });
        expect(await viewed().textContent()).toBe('photo 0.jpg');
    });

    it('reads a long folder a page at a time, from the grid and from the viewer', async () => {
        link.folders.root = photos(150);
        await visit();
        await tiles().first().waitFor();
        expect(await tiles().count()).toBe(60);
        const more = page.getByRole('button', { name: 'Show more' });
        await more.click();
        await page.waitForFunction(() => document.activeElement?.textContent === 'photo 60.jpg');
        expect(await tiles().count()).toBe(120);

        await tiles().nth(119).click();
        await viewer().getByRole('button', { name: 'Next' }).click();
        await page.waitForFunction(() => document.querySelector('dialog h2').textContent === 'photo 120.jpg');
        await page.keyboard.press('Escape');
        expect(await tiles().count()).toBe(150);
        expect(await more.isHidden()).toBe(true);
        expect(await page.locator('.public-link-name').allTextContents()).toEqual(photos(150).map(item => item.name));
    });

    it('reads on in a folder while a page of the one before is still on its way', async () => {
        link.folders.root = [folder('sub', 'Selects'), ...photos(100)];
        link.folders.sub = photos(150, 'select');
        await visit();
        await tiles().first().waitFor();
        const hold = (uid) => {
            let release;
            link.held = { ...link.held, [uid]: new Promise(resolve => {
                release = resolve;
            }) };
            return release;
        };
        const more = page.getByRole('button', { name: 'Show more' });
        const releaseRoot = hold('root');
        await more.click();
        await tiles().first().click();
        await page.locator('nav').waitFor();
        expect(await more.isEnabled()).toBe(true);

        const releaseSub = hold('sub');
        await more.click();
        const late = page.waitForResponse(response => response.url().includes('folder=root'));
        releaseRoot();
        await late;
        // Asking again before the page is there would add it twice.
        expect(await more.isDisabled()).toBe(true);
        releaseSub();
        await tiles().nth(119).waitFor();
        expect(await tiles().count()).toBe(120);
        expect(await more.isEnabled()).toBe(true);
    });

    it('shows a shared file by itself, and when the link ends', async () => {
        link.root = { ...file('solo', 'pier.jpg', 'image/jpeg', 1536), expiresAt: '2031-05-04T12:00:00.000Z' };
        await visit({ locale: 'en-US', timezoneId: 'UTC' });
        await heading().waitFor();
        expect(await heading().textContent()).toBe('pier.jpg');
        expect(await page.locator('main .public-link-details').textContent())
            .toMatch(/^1\.5 kB · Available until May 4, 2031 at 12:00.PM$/);
        expect(await page.getByRole('link', { name: 'Download' }).getAttribute('href')).toMatch(/\/file\/solo\?download=1$/);
        expect(requests.some(req => req.path === '/items')).toBe(false);
    });

    it('says so when a folder is empty', async () => {
        link.folders.root = [];
        await visit();
        await page.locator('.public-link-empty').waitFor();
    });

    it('says a link that is off, or never was, does not work', async () => {
        link.on = false;
        for ( const address of [token, 'never.was'] ) {
            await visit({}, address);
            await page.getByRole('alert').filter({ hasText: 'This link doesn’t work' }).waitFor();
            expect(await page.title()).toBe('Puter');
            await context.close();
        }
        // Turned off while someone is looking.
        link.on = true;
        await visit();
        await tiles().first().waitFor();
        link.on = false;
        await tiles().first().click();
        await page.getByRole('alert').filter({ hasText: 'This link doesn’t work' }).waitFor();
    });

    it('offers another try when the server fails', async () => {
        link.failing = true;
        await visit();
        const retry = page.getByRole('button', { name: 'Retry' });
        await retry.waitFor();
        link.failing = false;
        await retry.click();
        await tiles().first().waitFor();
    });

    it.each([
        ['desktop', 'light', { width: 1280, height: 800 }],
        ['desktop', 'dark', { width: 1280, height: 800 }],
        ['phone', 'light', { width: 360, height: 740 }],
        ['phone', 'dark', { width: 360, height: 740 }],
    ])('fits a %s in %s mode', async (_name, colorScheme, viewport) => {
        link.folders.root[1].name = `${'a-very-long-name-'.repeat(12)}.jpg`;
        link.root.name = 'unbroken'.repeat(30);
        await visit({ viewport, colorScheme });
        await tiles().first().waitFor();
        const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
        expect(background).toBe(colorScheme === 'dark' ? 'rgb(30, 30, 30)' : 'rgb(255, 255, 255)');
        const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        expect(await overflow()).toBeLessThanOrEqual(0);
        await tiles().nth(1).click();
        await viewer().waitFor();
        expect(await overflow()).toBeLessThanOrEqual(0);
        for ( const control of ['Close', 'Previous', 'Next'] ) {
            const box = await viewer().getByRole('button', { name: control }).boundingBox();
            expect(box.x).toBeGreaterThanOrEqual(0);
            expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
            expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
        }
    });
});

describe('public link page that takes files', { timeout: 30000 }, () => {
    const MB = 1024 * 1024;
    const bytes = (size, fill = 'x') => Buffer.alloc(size, fill);
    const blob = (name, size = 1000) => ({ name, mimeType: 'application/octet-stream', buffer: bytes(size, name) });
    const choose = files => page.locator('input[type=file]').setInputFiles(files);
    const row = name => page.locator('.public-link-uploads li').filter({ hasText: name });
    const says = (name, words) => row(name).filter({ hasText: words }).waitFor();
    const names = () => page.locator('.public-link-uploads .public-link-name').allTextContents();
    const spoken = words => page.getByRole('status').filter({ hasText: words }).waitFor({ state: 'attached' });
    /** Ends the page's wait before it tries again. */
    const wake = () => page.evaluate(() => {
        dispatchEvent(new Event('online'));
    });
    const wakeUntil = async (promise) => {
        let isDone = false;
        const waited = promise.finally(() => {
            isDone = true;
        });
        while ( ! isDone ) {
            await wake();
            await page.waitForTimeout(50);
        }
        await waited;
    };
    const hold = (kind) => {
        let release;
        link.held = { ...link.held, [kind]: new Promise(resolve => {
            release = resolve;
        }) };
        return () => {
            delete link.held[kind];
            release();
        };
    };
    const started = () => requests.filter(({ method, path }) => method === 'POST' && path === '/uploads');
    const given = () => uploads.map(({ name, state }) => [name, state]);

    beforeEach(() => {
        link.root = {
            mode: 'upload', title: 'Photos from Saturday', username: 'harbour_studio',
            maxFileSize: 10 * MB, expiresAt: '2031-05-04T12:00:00.000Z',
        };
    });

    it('says where files go, and asks for nothing else', async () => {
        await visit({ locale: 'en-US', timezoneId: 'UTC' });
        await heading().waitFor();
        expect(await heading().textContent()).toBe('Photos from Saturday');
        expect(await page.title()).toBe('Photos from Saturday');
        expect(await page.locator('main header p').allTextContents()).toEqual([
            'Files go to harbour_studio on Puter',
            expect.stringMatching(/^Up to 10 MB per file · Available until May 4, 2031 at 12:00.PM$/),
        ]);
        expect(await page.locator('main strong').textContent()).toBe('harbour_studio');
        expect(requests).toHaveLength(1);
        await context.close();

        link.root.title = null;
        await visit();
        await heading().waitFor();
        expect([await heading().textContent(), await page.title()]).toEqual(['Send files', 'Send files']);
    });

    it('writes the title and the names of files as text', async () => {
        const markup = '<img src=x onerror="document.title=1">';
        link.root = { ...link.root, title: markup, username: markup };
        await visit();
        await choose([blob(`${markup}.jpg`)]);
        await says(markup, 'Sent');
        expect(await heading().textContent()).toBe(markup);
        expect(await page.locator('main strong').textContent()).toBe(markup);
        expect(await names()).toEqual([`${markup}.jpg`]);
        expect(await page.locator('img[src="x"]').count()).toBe(0);
        expect(await page.title()).toBe(markup);
    });

    it('sends every byte of several files, a few at a time, with no session', async () => {
        await visit({ storageState: {
            cookies: [{ name: 'session', value: 'secret', domain: 'api.puter.localhost', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
            origins: [],
        } });
        const release = hold('part');
        const files = Array.from({ length: 7 }, (_, at) => blob(`${at}.bin`, PART_SIZE * 3 + at));
        await choose(files);
        await expect.poll(() => underway.size).toBe(6);
        expect(uploads).toHaveLength(3);
        await says('6.bin', 'Waiting');
        await page.getByText('Files sent: 0 of 7', { exact: true }).waitFor();
        release();
        await page.getByText('Files sent: 7 of 7', { exact: true }).first().waitFor();
        expect(mostUnderway).toBe(6);
        for ( const { name, buffer } of files ) {
            const { parts, state } = uploads.find(upload => upload.name === name);
            const sent = [...parts].sort(([a], [b]) => a - b).map(([, part]) => part);
            expect(state).toBe('sent');
            expect(sent.map(part => part.length)).toEqual([PART_SIZE, PART_SIZE, PART_SIZE, buffer.length - 3 * PART_SIZE].filter(Boolean));
            expect(Buffer.concat(sent).equals(buffer)).toBe(true);
        }
        expect(await page.locator('.public-link-uploads button:visible, progress:visible').count()).toBe(0);
        for ( const req of requests ) expect([req.cookie, req.auth]).toEqual([undefined, undefined]);
    });

    it('refuses an empty file, one too large and a folder without asking', async () => {
        link.root.maxFileSize = 2000;
        await visit();
        await choose([blob('nothing.txt', 0), blob('huge.tif', 2001), blob('fits.txt', 2000)]);
        await says('nothing.txt', 'empty');
        await says('huge.tif', 'Too large. A file can have up to 2 kB.');
        await says('fits.txt', 'Sent');
        await spoken('Files sent: 1 of 3 · Not sent: 2');

        await page.evaluate(() => {
            DataTransferItem.prototype.webkitGetAsEntry = function () {
                return { isDirectory: this.getAsFile().name === 'Album' };
            };
            const dataTransfer = new DataTransfer();
            dataTransfer.items.add(new File([], 'Album'));
            dataTransfer.items.add(new File(['x'], 'beside.txt'));
            for ( const type of ['dragover', 'drop'] ) {
                document.body.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
            }
        });
        await says('Album', 'A folder can’t be sent');
        await says('beside.txt', 'Sent');
        expect(started().map(({ body }) => body.name)).toEqual(['fits.txt', 'beside.txt']);
        // None of them can go another time.
        expect(await page.getByRole('button', { name: 'Retry' }).count()).toBe(0);
    });

    it('cancels a file, before its upload has begun and after, and sends it on Retry', async () => {
        await visit();
        const releaseStart = hold('start');
        const releasePart = hold('part');
        await choose([blob('early.bin'), blob('late.bin', PART_SIZE * 2)]);
        await expect.poll(() => started().length).toBe(2);
        await page.getByRole('button', { name: 'Cancel early.bin' }).click();
        await says('early.bin', 'Cancelled');
        releaseStart();
        await expect.poll(() => underway.size).toBe(2);
        await page.getByRole('button', { name: 'Cancel late.bin' }).click();
        await says('late.bin', 'Cancelled');
        await expect.poll(given).toEqual(expect.arrayContaining([['early.bin', 'given up'], ['late.bin', 'given up']]));
        await expect.poll(() => underway.size).toBe(0);
        await page.getByText('Files sent: 0 of 2', { exact: true }).first().waitFor();

        releasePart();
        await page.getByRole('button', { name: 'Retry early.bin' }).click();
        await says('early.bin', 'Sent');
        await says('late.bin', 'Cancelled');
        expect(uploads).toHaveLength(3);
    });

    it('lets a cancelled upload end before the file is started again', async () => {
        link.places = 1;
        await visit();
        const file = 'last place.bin';
        const again = async () => {
            await page.getByRole('button', { name: `Cancel ${file}` }).click();
            await page.getByRole('button', { name: `Retry ${file}` }).click();
        };
        const releaseStart = hold('start');
        await choose([blob(file)]);
        await expect.poll(() => started().length).toBe(1);
        // Cancelled before the server has answered, and then once it's underway.
        await again();
        const releasePart = hold('part');
        releaseStart();
        await expect.poll(() => underway.size).toBe(1);
        const releaseDelete = hold('delete');
        await again();
        await expect.poll(() => requests.filter(({ method }) => method === 'DELETE').length).toBe(2);
        releasePart();
        releaseDelete();
        await says(file, 'Sent');
        expect(given()).toEqual([[file, 'given up'], [file, 'given up'], [file, 'sent']]);
        expect(started()).toHaveLength(3);

        // One that doesn't end holds the next up for a few seconds only.
        link.places = Infinity;
        hold('part');
        await choose([blob('slow.bin')]);
        await expect.poll(() => underway.size).toBe(1);
        hold('delete');
        await page.getByRole('button', { name: 'Cancel slow.bin' }).click();
        delete link.held.part;
        await page.getByRole('button', { name: 'Retry slow.bin' }).click();
        await says('slow.bin', 'Sent');
    });

    it('goes on where it was once a lost connection is back', async () => {
        await visit();
        await choose([blob('warm-up.bin')]);
        await says('warm-up.bin', 'Sent');
        const release = hold('part');
        await choose([blob('long.bin', PART_SIZE * 4)]);
        await expect.poll(() => underway.size).toBe(2);
        await context.setOffline(true);
        // The browser may repeat one by itself.
        await expect.poll(() => {
            for ( const req of underway ) req.destroy();
            return row('long.bin').textContent();
        }).toContain('Connection lost. Trying again…');
        release();
        await context.setOffline(false);
        await says('long.bin', 'Sent');
        expect(uploads).toHaveLength(2);
        expect(uploads[1].puts).toBe(4);
    });

    it('takes a request that stands still for dead', async () => {
        await visit({}, 'never.was');
        await page.clock.install();
        await page.goto(`${origin}/s/${token}`);
        const release = hold('part');
        await choose([blob('stalled.bin', PART_SIZE * 2)]);
        await expect.poll(() => underway.size).toBe(2);
        // What comes after these two gets through.
        delete link.held.part;
        await page.clock.fastForward(61_000);
        await says('stalled.bin', 'Connection lost');
        await wakeUntil(says('stalled.bin', 'Sent'));
        release();
        expect([uploads.length, uploads[0].puts]).toEqual([1, 2]);
    });

    it('sends only the parts that are missing when a part fails', async () => {
        link.refusals = { part: [[503, 'SlowDown'], [500, 'InternalError']] };
        await visit();
        await choose([blob('long.bin', PART_SIZE * 6)]);
        await wakeUntil(says('long.bin', 'Sent'));
        expect([uploads.length, uploads[0].puts]).toEqual([1, 6]);
    });

    it('gives up a file after a while, and goes on with its parts on Retry', async () => {
        link.refusals = { complete: Array.from({ length: 9 }, () => [503, 'link_unavailable']) };
        await visit();
        await choose([blob('patient.bin', PART_SIZE * 2)]);
        await wakeUntil(says('patient.bin', 'couldn’t be sent'));
        await spoken('Files sent: 0 of 1 · Not sent: 1');
        await page.getByRole('button', { name: 'Retry patient.bin' }).click();
        await says('patient.bin', 'Sent');
        expect([uploads.length, uploads[0].puts]).toEqual([1, 2]);
    });

    it('starts a file over by itself when storage takes no more of it, three times at most', async () => {
        const denied = [403, 'AccessDenied'];
        link.refusals = { part: [denied] };
        await visit();
        await choose([blob('again.bin')]);
        await says('again.bin', 'Sent');
        expect(uploads.map(({ state }) => state)).toEqual(['given up', 'sent']);

        link.refusals = { part: [denied, denied, denied] };
        await choose([blob('never.bin')]);
        await says('never.bin', 'This file couldn’t be sent');
        expect(uploads).toHaveLength(5);
        await page.getByRole('button', { name: 'Retry never.bin' }).click();
        await says('never.bin', 'Sent');
    });

    it.each([
        ['session_required', 400, 'This file couldn’t be sent'],
        ['upload_failed', 409, 'This file couldn’t be sent'],
        ['not_found', 404, 'couldn’t be confirmed'],
    ])('leaves it to the visitor to send a file again once finishing it ended in %s', async (code, status, said) => {
        link.refusals = { complete: [[status, code]] };
        await visit();
        await choose([blob('again.bin', PART_SIZE * 2)]);
        await says('again.bin', said);
        await spoken('Files sent: 0 of 1 · Not sent: 1');
        expect(uploads).toHaveLength(1);
        await page.getByRole('button', { name: 'Retry again.bin' }).click();
        await says('again.bin', 'Sent');
        expect(uploads.map(({ state }) => state)).toEqual(['given up', 'sent']);
    });

    it('sends no second copy of a file when the answer that it arrived was lost', async () => {
        link.lost = [[404, 'not_found']];
        await visit();
        await choose([blob('arrived.bin')]);
        await wakeUntil(says('arrived.bin', 'couldn’t be confirmed'));
        expect(uploads.map(({ state }) => state)).toEqual(['sent']);
    });

    it('asks for a file again that was still being finished, before it sends it again', async () => {
        const busy = Array.from({ length: 5 }, () => [409, 'conflict']);
        const asked = () => requests.filter(({ path }) => path.endsWith('/complete')).length;
        const retry = name => page.getByRole('button', { name: `Retry ${name}` }).click();
        link.refusals = { complete: [...busy] };
        await visit();
        await choose([blob('slow.bin')]);
        await wakeUntil(says('slow.bin', 'couldn’t be confirmed'));
        expect([uploads.length, asked()]).toEqual([1, 5]);
        await retry('slow.bin');
        await says('slow.bin', 'Sent');
        expect([uploads.length, asked()]).toEqual([1, 6]);

        link.refusals = { complete: [...busy, ...busy] };
        await choose([blob('stuck.bin')]);
        await wakeUntil(says('stuck.bin', 'couldn’t be confirmed'));
        await retry('stuck.bin');
        await wakeUntil(says('stuck.bin', 'couldn’t be confirmed'));
        expect(uploads).toHaveLength(2);
        await retry('stuck.bin');
        await wakeUntil(says('stuck.bin', 'Sent'));
        expect(uploads).toHaveLength(3);
    });

    it('says when the link is full, and asks only for files that may still fit', async () => {
        link.room = 100;
        await visit();
        await choose([blob('large.bin', 5000), blob('a.bin', 10), blob('b.bin', 10), blob('larger.bin', 6000), blob('c.bin', 10)]);
        await says('large.bin', 'This link can’t take more files');
        await says('larger.bin', 'This link can’t take more files');
        for ( const name of ['a.bin', 'b.bin', 'c.bin'] ) await says(name, 'Sent');
        const notice = page.getByRole('alert').filter({ hasText: 'Let harbour_studio know' });
        await notice.waitFor();
        expect(started().map(({ body }) => body.name)).not.toContain('larger.bin');

        // Somebody made room.
        delete link.room;
        await page.getByRole('button', { name: 'Retry larger.bin' }).click();
        await says('larger.bin', 'Sent');
        await expect.poll(() => page.getByRole('alert').textContent()).toBe('');
    });

    it('says that the link is full before any file is chosen, and takes none', async () => {
        link.root.full = true;
        await visit();
        await page.getByRole('alert').filter({ hasText: 'Let harbour_studio know' }).waitFor();
        expect(await page.getByRole('button', { name: 'Choose files' }).isVisible()).toBe(false);
        expect(await page.locator('.public-link-drop').isVisible()).toBe(false);
        await choose([blob('late.bin')]);
        expect(await page.locator('.public-link-uploads li').count()).toBe(0);
        expect(started()).toHaveLength(0);
    });

    it('goes by the size the link takes now', async () => {
        link.refusals = { start: [[413, 'file_too_large', { maxFileSize: 1024 }]] };
        await visit();
        await choose([blob('photo.bin', 3000)]);
        await says('photo.bin', 'Too large. A file can have up to 1 kB.');
        await choose([blob('other.bin', 1025)]);
        await says('other.bin', 'Too large');
        expect(started()).toHaveLength(1);
    });

    it('waits while too many files are being sent through the link', async () => {
        link.refusals = { start: [[429, 'too_many_requests'], [429, 'too_many_requests']] };
        await visit();
        await choose([blob('patient.bin')]);
        await says('patient.bin', 'Waiting');
        await wakeUntil(says('patient.bin', 'Sent'));

        link.refusals.start = Array.from({ length: 9 }, () => [429, 'too_many_requests']);
        await choose([blob('unlucky.bin')]);
        await wakeUntil(says('unlucky.bin', 'Try again later'));
    });

    it('keeps the list of what was sent when the link ends halfway', async () => {
        await visit();
        await choose([blob('before.bin')]);
        await says('before.bin', 'Sent');
        const release = hold('part');
        await choose([1, 2, 3, 4, 5].map(at => blob(`${at}.bin`)));
        await expect.poll(() => underway.size).toBe(3);
        link.on = false;
        release();
        await page.getByRole('alert').filter({ hasText: 'This link doesn’t work' }).waitFor();
        await expect.poll(() => page.locator('.public-link-uploads .public-link-details').allTextContents())
            .toEqual(['Sent', ...Array(5).fill('Not sent')]);
        expect(await page.getByRole('button').count()).toBe(0);
        expect(await page.getByText('Available until').isVisible()).toBe(false);
        await spoken('Files sent: 1 of 6 · Not sent: 5');
        // Where it began, the page has nothing to say but that.
        await page.reload();
        await page.getByRole('alert').filter({ hasText: 'This link doesn’t work' }).waitFor();
        expect(await page.locator('.public-link-drop').count()).toBe(0);
    });

    it('asks for a file again that changed on the disk', async () => {
        const changing = path.join(directory, 'changing.bin');
        await writeFile(changing, bytes(1000));
        await visit();
        const release = hold('start');
        await choose(changing);
        await expect.poll(() => started().length).toBe(1);
        await appendFile(changing, bytes(1000));
        release();
        await says('changing.bin', 'can’t be read');
        await expect.poll(given).toEqual([['changing.bin', 'given up']]);
    });

    it('warns before leaving only while something is being sent, and gives up what was', async () => {
        const asked = [];
        await visit();
        page.on('dialog', async (dialog) => {
            asked.push(dialog.type());
            await dialog.accept();
        });
        const release = hold('part');
        await page.getByText('or drop them here').click();
        await choose([blob('half.bin')]);
        await expect.poll(() => underway.size).toBe(1);
        await page.goto(`${origin}/s/never.was`);
        expect(asked).toEqual(['beforeunload']);
        await expect.poll(given).toEqual([['half.bin', 'given up']]);
        release();

        await page.goto(`${origin}/s/${token}`);
        await page.getByText('or drop them here').click();
        await choose([blob('whole.bin')]);
        await says('whole.bin', 'Sent');
        await page.goto(`${origin}/s/never.was`);
        expect(asked).toHaveLength(1);
    });

    it('works with the keyboard alone, and keeps the focus in the list', async () => {
        await visit();
        await heading().waitFor();
        await page.keyboard.press('Tab');
        const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press('Enter')]);
        expect(chooser.isMultiple()).toBe(true);
        const release = hold('part');
        await chooser.setFiles([blob('a.bin'), blob('b.bin')]);
        await expect.poll(() => underway.size).toBe(2);
        const focused = () => page.evaluate(() =>
            document.activeElement.getAttribute('aria-label') ?? document.activeElement.innerText);
        await page.keyboard.press('Tab');
        expect(await focused()).toBe('Cancel a.bin');
        await page.keyboard.press('Enter');
        expect(await focused()).toBe('Retry a.bin');
        await page.keyboard.press('Tab');
        expect(await focused()).toBe('Cancel b.bin');
        release();
        await says('b.bin', 'Sent');
        expect(await focused()).toMatch(/^b\.bin\s+Sent$/);
        // The rest of what changes is only there to be read.
        expect(await page.locator('[aria-live], [role=status], [role=alert]').count()).toBe(3);
        await spoken('Files sent: 1 of 2');
    });

    it.each([
        ['desktop', 'light', { width: 1280, height: 800 }],
        ['desktop', 'dark', { width: 1280, height: 800 }],
        ['phone', 'light', { width: 390, height: 844 }],
        ['phone', 'dark', { width: 390, height: 844 }],
    ])('fits a %s in %s mode', async (_name, colorScheme, viewport) => {
        link.root = { ...link.root, title: 'unbroken'.repeat(12), username: 'u'.repeat(45) };
        await visit({ viewport, colorScheme });
        const release = hold('part');
        const long = `${'a-very-long-name-'.repeat(12)}.jpg`;
        await choose([blob(long), blob('nothing.txt', 0)]);
        await expect.poll(() => underway.size).toBe(1);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        expect(overflow).toBeLessThanOrEqual(0);
        const box = await page.getByRole('button', { name: 'Cancel' }).boundingBox();
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        expect(box.height).toBeGreaterThanOrEqual(40);
        release();
        await says(long, 'Sent');
    });
});
