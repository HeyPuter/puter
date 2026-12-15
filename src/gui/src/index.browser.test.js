import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from '@playwright/test';
import express from 'express';
import { Server } from 'socket.io';
import webpack from 'webpack';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let browser;
let server;
let io;
let directory;
let origin;
const handshakes = [];
const sessionToken = 'gui-boot-test-session';
const guiRoot = fileURLToPath(new URL('../', import.meta.url));

beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'puter-gui-boot-'));
    await new Promise((resolve, reject) => {
        const compiler = webpack({
            mode: 'development',
            entry: {
                gui: path.join(guiRoot, 'src/index.js'),
                sdk: path.join(guiRoot, '../puter-js/src/index.js'),
            },
            output: { path: directory, filename: '[name].js' },
        });
        compiler.run((error, stats) => compiler.close(closeError => {
            if ( error || closeError ) return reject(error || closeError);
            if ( stats.hasErrors() ) return reject(new Error(stats.toString()));
            resolve();
        }));
    });
    const app = express();
    app.use('/dist', express.static(directory));
    for ( const sdkPath of ['/sdk/puter.dev.js', '/puter.js/v2', '/custom-sdk.js'] ) {
        app.get(sdkPath, (_req, res) => res.sendFile(path.join(directory, 'sdk.js')));
    }
    app.get('/dist/bundle.min.css', (_req, res) => res.type('css').send(''));
    app.get('/', (req, res) => res.send(`<!DOCTYPE html><html><body>
        <script>
            window.gui_env = ${JSON.stringify(req.query.mode ?? 'prod')};
            window.auth_token = localStorage.getItem('auth_token_v2');
            window.initgui = () => { window.booted = true; };
        </script>
        <script src="/dist/gui.js"></script>
        <script>
            window.gui({
                gui_origin: location.origin,
                api_origin: ${JSON.stringify(req.query.configured ?? origin)},
                puterjs_bundle: '/custom-sdk.js'
            });
        </script>
    </body></html>`));
    server = await new Promise((resolve, reject) => {
        const listener = app.listen(0, '127.0.0.1', error => error ? reject(error) : resolve(listener));
    });
    origin = `http://127.0.0.1:${server.address().port}`;
    io = new Server(server, { cors: { origin: true, credentials: true } });
    io.on('connection', socket => handshakes.push(socket.handshake.auth.auth_token));
    browser = await chromium.launch({ args: ['--host-resolver-rules=MAP *.puter.test 127.0.0.1'] });
}, 60000);

afterAll(async () => {
    await browser?.close();
    if ( io ) await new Promise(resolve => io.close(resolve));
    if ( directory ) await rm(directory, { recursive: true, force: true });
});

/** Boots the real GUI loader and SDK, recording every socket destination. */
const boot = async ({ guiOrigin = origin, storedOrigin, signedIn = true, query = {} } = {}) => {
    handshakes.length = 0;
    const context = await browser.newContext({ storageState: {
        cookies: [],
        origins: [{ origin: guiOrigin, localStorage: [
            ...(signedIn ? [{ name: 'auth_token_v2', value: sessionToken }] : []),
            ...(storedOrigin ? [{ name: 'api_origin', value: storedOrigin }] : []),
        ] }],
    } });
    const page = await context.newPage();
    await page.route('https://api.puter.com/**', route => route.abort());
    await page.routeWebSocket('wss://api.puter.com/**', socket => socket.close());
    const sockets = [];
    page.on('websocket', socket => sockets.push(new URL(socket.url()).origin));
    await page.goto(`${guiOrigin}/?${new URLSearchParams(query)}`);
    await page.waitForFunction(() => window.booted);
    return { context, page, sockets };
};

describe('the GUI API origin before the SDK loads', () => {
    it.each(['dev', 'dev2', 'prod'])('connects only to the configured origin in %s mode', async mode => {
        const { context, page, sockets } = await boot({ query: { mode } });
        try {
            expect(await page.evaluate(() => puter.APIOrigin)).toBe(origin);
            await page.waitForFunction(() => window.puter.fs.socket?.connected);
            expect(sockets).toEqual([origin.replace('http:', 'ws:')]);
            expect(handshakes).toEqual([sessionToken]);
        } finally {
            await context.close();
        }
    });

    it('ignores URL and stored origins on a hosted deployment before connecting', async () => {
        const { context, page, sockets } = await boot({
            guiOrigin: `http://desktop.puter.test:${server.address().port}`,
            storedOrigin: 'https://stored.example',
            query: { api_origin: 'https://url.example' },
        });
        try {
            await page.waitForFunction(() => window.puter.fs.socket?.connected);
            expect(sockets).toEqual([origin.replace('http:', 'ws:')]);
            expect(handshakes).toEqual([sessionToken]);
            expect(await page.evaluate(() => localStorage.getItem('api_origin'))).toBeNull();
        } finally {
            await context.close();
        }
    });

    it('uses a local URL override for the first connection and keeps it across reloads', async () => {
        const { context, page, sockets } = await boot({
            storedOrigin: 'https://stored.example',
            query: { configured: 'https://configured.example', api_origin: origin },
        });
        try {
            await page.waitForFunction(() => window.puter.fs.socket?.connected);
            expect(await page.evaluate(() => localStorage.getItem('api_origin'))).toBe(origin);
            await page.goto(`${origin}/?configured=https://configured.example`);
            await page.waitForFunction(() => window.booted && window.puter.fs.socket?.connected);
            expect(await page.evaluate(() => localStorage.getItem('api_origin'))).toBe(origin);
            expect(sockets).toEqual(Array(2).fill(origin.replace('http:', 'ws:')));
            expect(handshakes).toEqual([sessionToken, sessionToken]);
        } finally {
            await context.close();
        }
    });

    it('loads without a socket when signed out', async () => {
        const { context, page, sockets } = await boot({ signedIn: false });
        try {
            expect(await page.evaluate(() => puter.APIOrigin)).toBe(origin);
            expect(await page.evaluate(() => puter.fs.socket)).toBeNull();
            expect(sockets).toEqual([]);
            expect(handshakes).toEqual([]);
        } finally {
            await context.close();
        }
    });
});
