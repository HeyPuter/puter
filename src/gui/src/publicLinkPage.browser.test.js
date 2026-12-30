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
import { mkdtemp, rm } from 'node:fs/promises';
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
        });
        res.setHeader('Content-Security-Policy', csp);
        res.send(html);
    });
    const api = express.Router();
    api.use((req, res, next) => {
        requests.push({ path: req.path, query: req.query, cookie: req.headers.cookie, auth: req.headers.authorization });
        res.setHeader('Access-Control-Allow-Origin', '*');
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
    app.use(`/share/public/${token}`, api);
    app.use('/share/public', (_req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.status(404).json({ code: 'link_not_found' });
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
