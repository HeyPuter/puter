import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// weblink.js opens the icon picker, which needs the page.
vi.mock('../UI/UIWindow.js', () => ({ default: vi.fn() }));
vi.mock('../UI/UIAlert.js', () => ({ default: vi.fn() }));

const MB = 1024 * 1024;
const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const OTHER_PNG = 'data:image/png;base64,iVBORw0KGgp=';
const UID = 'app-0d1c2b3a-1111-2222-3333-444455556666';

let item_icon;
let createWeblinkData;
let forgetShortcutIcon;
/** Contents by path; the read below answers from here. */
let files;
let bytesRead;

const defaultIcon = { '.app': 'app.svg', '.weblink': 'link.svg' };
const shortcut = (icon, extra = {}) => JSON.stringify({ app: 'notes', title: 'Notes', icon, ...extra });

const entry = (name, content, extra = {}) => {
    const path = `/alice/Shared/${name}`;
    files.set(path, content);
    return { name, path, uid: `uid-${name}`, is_dir: false, size: content.length, modified: 1000, ...extra };
};

const imageOf = async fsentry => (await item_icon(fsentry)).image;

beforeEach(async () => {
    files = new Map();
    bytesRead = 0;
    vi.stubGlobal('window', {
        trash_path: '/alice/Trash',
        appdata_path: '/alice/AppData',
        gui_origin: 'https://puter.test',
        api_origin: 'https://api.puter.test',
        hosting_domain: 'site.test',
        // Each icon's value is its own file name, so a test can tell which one was picked.
        icons: new Proxy({}, { get: (_icons, name) => name }),
    });
    vi.stubGlobal('puter', {
        fs: {
            read: vi.fn(async ({ path, byte_count }) => {
                const content = files.get(path).slice(0, byte_count);
                bytesRead += content.length;
                return new Blob([content]);
            }),
        },
    });
    // Read icons are kept for the life of the page; each test gets a new one.
    vi.resetModules();
    ({ default: item_icon } = await import('./itemIcon.js'));
    ({ createWeblinkData } = await import('./weblink.js'));
    ({ forgetShortcutIcon } = await import('./shortcutIcon.js'));
});

afterEach(() => vi.unstubAllGlobals());

describe.each(['.app', '.weblink'])('the icon of a %s file', (extension) => {
    it('is the one stored in the file', async () => {
        expect(await item_icon(entry(`Notes${extension}`, shortcut(PNG)))).toEqual({ image: PNG, type: 'icon' });
    });

    it('is the default one for a file too large to be a shortcut, without reading it', async () => {
        const file = entry(`Notes${extension}`, shortcut(PNG, { padding: 'x'.repeat(5 * MB) }));
        const image = await imageOf(file);
        expect(bytesRead).toBe(0);
        expect(image).toBe(defaultIcon[extension]);
    });

    it('takes a bounded read when the size is not listed', async () => {
        const file = entry(`Notes${extension}`, shortcut(PNG, { padding: 'x'.repeat(5 * MB) }), { size: undefined });
        const image = await imageOf(file);
        expect(bytesRead).toBeLessThanOrEqual(MB);
        expect(image).toBe(defaultIcon[extension]);
    });

    it.each(['', 'not json', 'null', '{}'])('is the default one when the file holds %j', async (content) => {
        expect(await imageOf(entry(`Notes${extension}`, content))).toBe(defaultIcon[extension]);
    });

    it('is read once for the same version of the file', async () => {
        const file = entry(`Notes${extension}`, shortcut(PNG));
        await Promise.all([imageOf(file), imageOf({ ...file })]);
        expect(await imageOf({ ...file })).toBe(PNG);
        expect(puter.fs.read).toHaveBeenCalledTimes(1);
    });

    it('is read once when the file has none to show', async () => {
        const file = entry(`Notes${extension}`, '{}');
        await imageOf(file);
        await imageOf(file);
        expect(puter.fs.read).toHaveBeenCalledTimes(1);
    });

    it('is read again after the file changes', async () => {
        await imageOf(entry(`Notes${extension}`, shortcut(PNG)));
        expect(await imageOf(entry(`Notes${extension}`, shortcut(OTHER_PNG), { modified: 1001 }))).toBe(OTHER_PNG);
    });

    it('is read again once forgotten', async () => {
        const file = entry(`Notes${extension}`, shortcut(PNG));
        await imageOf(file);
        files.set(file.path, shortcut(OTHER_PNG));
        forgetShortcutIcon(file.path);
        expect(await imageOf(file)).toBe(OTHER_PNG);
    });

    it('is read again after a failed read', async () => {
        const file = entry(`Notes${extension}`, shortcut(PNG));
        puter.fs.read.mockRejectedValueOnce(new Error('offline'));
        expect(await imageOf(file)).toBe(defaultIcon[extension]);
        expect(await imageOf(file)).toBe(PNG);
    });
});

describe('the icon of an .app file', () => {
    it.each([
        PNG,
        'data:image/svg+xml;base64,PHN2Zy8+',
        'data:image/svg+xml;utf8,%3Csvg/%3E',
        `https://api.puter.test/app-icon/${UID}`,
        `https://api.puter.test/app-icon/${UID}/64`,
        `https://puter-app-icons.site.test/${UID}.png`,
        `https://puter-app-icons.site.test/${UID}-128.png`,
    ])('may be %s', async (icon) => {
        expect(await imageOf(entry('Notes.app', shortcut(icon)))).toBe(icon);
    });

    it('may be a path on Puter\'s own origin', async () => {
        expect(await imageOf(entry('Notes.app', shortcut(`/app-icon/${UID}`)))).toBe(`https://puter.test/app-icon/${UID}`);
    });

    it('may be on an icons site served from another port', async () => {
        window.hosting_domain = 'site.puter.localhost';
        const icon = `http://puter-app-icons.site.puter.localhost:4100/${UID}-64.png`;
        expect(await imageOf(entry('Notes.app', shortcut(icon)))).toBe(icon);
    });

    it.each([
        'https://elsewhere.example/icon.png',
        '//elsewhere.example/icon.png',
        `https://elsewhere.example/app-icon/${UID}`,
        `https://elsewhere.example/${UID}-64.png`,
        `https://api.puter.test@elsewhere.example/app-icon/${UID}`,
        `https://puter-app-icons.site.test.elsewhere.example/${UID}.png`,
        // Anyone can publish a site on the hosting domain.
        'https://alice.site.test/icon.png',
        `https://alice.site.test/${UID}.png`,
        'https://puter-app-icons.site.test/other.png',
        'https://api.puter.test/read?file=/alice/icon.png',
        'https://api.puter.test/app-icon/../read',
        'https://puter.test/other.png',
        `ftp://puter-app-icons.site.test/${UID}.png`,
        'data:text/html,hello',
        'data:image/png;base64,iVBO" title="x',
        'icon.png',
        { href: 'https://elsewhere.example/icon.png' },
        1,
    ])('is the default one instead of %j', async (icon) => {
        expect(await item_icon(entry('Notes.app', shortcut(icon)))).toEqual({ image: 'app.svg', type: 'icon' });
    });
});

it('shows the largest icon a web link can be given', async () => {
    const icon = `data:image/svg+xml;base64,${btoa('x'.repeat(512 * 1024))}`;
    const content = JSON.stringify(createWeblinkData({ url: 'https://example.com', domain: 'example.com', linkName: 'Example', simpleName: 'example', icon }));
    expect(await imageOf(entry('Example.weblink', content))).toBe(icon);
});
