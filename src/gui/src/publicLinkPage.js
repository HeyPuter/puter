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

import { loadLocale } from './i18n/embedI18n.js';
import { intlLocale } from './i18n/intlLocale.js';

const PAGE_SIZE = 60;
/** Originals a browser can draw, opened when an image has no preview. */
const BROWSER_IMAGE = /^image\/(png|jpeg|gif|webp|avif|bmp|svg\+xml)$/;
const ORIGINAL_MAX_BYTES = 20 * 1024 * 1024;
/** Waits before asking again for an image the server was too busy to give. */
const BUSY_WAITS_MS = [1000, 3000];

const ICONS = [
    [/^folder$/, 'folder'],
    [/^image\//, 'file-image'],
    [/^video\//, 'file-video'],
    [/^audio\//, 'file-audio'],
    [/^application\/pdf/, 'file-pdf'],
    [/^text\//, 'file-text'],
];

const config = JSON.parse(document.querySelector('#public-link-config').textContent);
const main = document.querySelector('#public-link');
// Whoever has the address has access: it goes to the API and nowhere else.
const api = `${config.apiOrigin}/share/public/${encodeURIComponent(location.pathname.split('/')[2] ?? '')}`;

window.locale = 'en';
try {
    window.locale = JSON.parse(localStorage.getItem('user_preferences') || '{}')?.language || 'en';
} catch { /* Corrupt or blocked preferences keep English. */ }

/** Text for `textContent`, so not encoded. */
const text = (key, values = []) => window.i18n(key, values, false);

const element = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
};

const button = (className, label, onclick) =>
    element('button', { type: 'button', className, textContent: label, onclick });

const fileUrl = item => `${api}/file/${item.uid}`;
const isImage = item => /^image\//.test(item.type ?? '');

/** A read that found nothing throws an error with `gone` set. */
async function read (path = '', query = {}) {
    const res = await fetch(`${api}${path}?${new URLSearchParams(query)}`, { credentials: 'omit' });
    if ( res.ok ) return await res.json();
    throw Object.assign(new Error(`HTTP ${res.status}`), { gone: res.status === 404 });
}

function formatSize (bytes) {
    const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];
    const step = bytes > 0 ? Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1) : 0;
    return new Intl.NumberFormat(undefined, {
        style: 'unit', unit: units[step], unitDisplay: step ? 'short' : 'long', maximumFractionDigits: 1,
    }).format(bytes / 1024 ** step);
}

const icon = item => element('img', {
    className: 'public-link-icon',
    src: `/icons/${ICONS.find(([type]) => type.test(item.type ?? ''))?.[1] ?? 'file'}.svg`,
    alt: item.isDir ? text('folder') : '',
});

/** An image that failed doesn't say why, so this asks. */
async function isBusy (url) {
    try {
        const res = await fetch(url, { credentials: 'omit' });
        await res.body?.cancel();
        // Fine by now also means: ask again.
        return res.ok || res.status === 503 || res.status === 429;
    } catch {
        return false;
    }
}

/** Tries each source in turn, waiting for a busy one, then calls `onfail`. */
function picture (sources, props, onfail) {
    const left = [...sources];
    const waits = [...BUSY_WAITS_MS];
    const image = element('img', { crossOrigin: 'anonymous', decoding: 'async', ...props });
    image.onerror = async () => {
        const { src } = image;
        if ( waits.length && await isBusy(src) ) {
            // Spread out, or a page of images would all come back at once.
            const wait = waits.shift() * (0.5 + Math.random());
            await new Promise(resolve => setTimeout(resolve, wait));
            if ( image.isConnected ) image.src = src;
            return;
        }
        if ( left.length ) image.src = left.shift();
        else onfail(image);
    };
    image.src = left.shift();
    return image;
}

// -- Page state --

/** The shared item. */
let root;
/** The ancestors of the folder on screen from the shared one down, itself last. */
let trail = [];
let items = [];
let cursor;
/** Bumped by each navigation, so an answer that arrives late is dropped. */
let visit = 0;

const grid = element('ul', { className: 'public-link-grid' });
const status = element('p', { className: 'public-link-status' });
status.setAttribute('role', 'status');
document.body.append(status);

const more = button('public-link-button public-link-more', '', () => showMore({ focus: true }));

// -- One file --

const details = item => [
    ...(item.size === null || item.size === undefined ? [] : [formatSize(item.size)]),
    ...(item.uid === root.uid && root.expiresAt ? [until()] : []),
].join(' · ');

const until = () => text('public_link_until', {
    date: new Date(root.expiresAt).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' }),
});

/** The image as large as fits, or an icon where there is none to show. */
function stage (item) {
    const box = element('div', { className: 'public-link-stage' });
    const bare = () => box.replaceChildren(
        icon(item),
        element('p', { textContent: text('public_link_no_preview') }),
    );
    if ( ! isImage(item) ) {
        bare();
        return box;
    }
    const sources = [`${api}/preview/${item.uid}`];
    if ( BROWSER_IMAGE.test(item.type) && item.size <= ORIGINAL_MAX_BYTES ) sources.push(fileUrl(item));
    box.append(picture(sources, { alt: item.name }, bare));
    return box;
}

const downloadUrl = item => `${fileUrl(item)}?download=1`;
const downloadLink = () => element('a', {
    className: 'public-link-button public-link-download', rel: 'noreferrer', textContent: text('download'),
});

function showFile () {
    const download = downloadLink();
    download.href = downloadUrl(root);
    main.replaceChildren(
        element('header', {},
                        element('h1', { textContent: root.name, dir: 'auto' }),
                        element('p', { className: 'public-link-details', textContent: details(root) })),
        stage(root),
        download,
    );
}

// -- The viewer: one file of a folder, over it --

const viewer = element('dialog', { className: 'public-link-viewer' });
const viewerName = element('h2', { id: 'public-link-viewer-name', dir: 'auto' });
const viewerDetails = element('p', { className: 'public-link-details' });
const viewerBody = element('div', { className: 'public-link-viewer-body' });
const closeButton = button('public-link-button', '', () => viewer.close());
const previousButton = button('public-link-button', '', () => step(-1));
const nextButton = button('public-link-button', '', () => step(1));
const viewerDownload = downloadLink();
let viewed = -1;

viewer.setAttribute('aria-labelledby', viewerName.id);
// Its own box inside the dialog, so a click on the dialog itself is outside.
viewer.append(element('div', { className: 'public-link-viewer-panel' },
                      element('header', {}, element('div', {}, viewerName, viewerDetails), closeButton),
                      viewerBody,
                      element('div', { className: 'public-link-viewer-actions' },
                              previousButton, viewerDownload, nextButton)));
viewer.onclick = ({ target }) => {
    if ( target === viewer ) viewer.close();
};
viewer.onclose = () => {
    viewerBody.replaceChildren();
    grid.children[viewed]?.querySelector('button').focus();
};
viewer.onkeydown = event => {
    if ( event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ) return;
    if ( event.key === 'ArrowLeft' ) step(-1);
    if ( event.key === 'ArrowRight' ) step(1);
};
document.body.append(viewer);

/** The nearest file on that side of `from`, or -1; folders are passed over. */
const fileFrom = (from, by) => {
    let at = from + by;
    while ( items[at]?.isDir ) at += by;
    return items[at] ? at : -1;
};

function syncSteps () {
    const [first, last] = [fileFrom(viewed, -1) < 0, fileFrom(viewed, 1) < 0 && ! cursor];
    // A disabled button loses focus, and the arrow keys with it.
    if ( (first && document.activeElement === previousButton) || (last && document.activeElement === nextButton) ) {
        closeButton.focus();
    }
    previousButton.disabled = first;
    nextButton.disabled = last;
}

function view (index) {
    const item = items[index];
    viewed = index;
    viewerName.textContent = item.name;
    viewerDetails.textContent = details(item);
    viewerBody.replaceChildren(stage(item));
    syncSteps();
    viewerDownload.href = downloadUrl(item);
    if ( ! viewer.open ) viewer.showModal();
}

async function step (by) {
    const from = viewed;
    let to = fileFrom(from, by);
    while ( to < 0 && by > 0 && cursor ) {
        if ( ! await showMore() ) return;
        to = fileFrom(from, by);
    }
    if ( ! viewer.open || viewed !== from ) return;
    if ( to >= 0 ) view(to);
    else syncSteps();
}

// -- A folder --

function tile (item, index) {
    const frame = element('span', { className: 'public-link-picture' });
    const placeholder = icon(item);
    frame.append(placeholder);
    if ( isImage(item) ) {
        frame.append(picture([`${api}/preview/${item.uid}`], {
            alt: '', loading: 'lazy', onload: () => placeholder.remove(),
        }, image => image.remove()));
    }
    const open = button('public-link-tile', '', () => {
        if ( item.isDir ) openFolder([...trail, { uid: item.uid, name: item.name }], { push: true });
        else view(index);
    });
    open.title = item.name;
    open.append(frame, element('span', { className: 'public-link-name', textContent: item.name, dir: 'auto' }));
    return element('li', {}, open);
}

function addPage (page) {
    const from = items.length;
    items.push(...page.items);
    cursor = page.cursor;
    grid.append(...page.items.map((item, at) => tile(item, from + at)));
    more.hidden = ! cursor;
}

const folderPage = (folder, after) => read('/items', {
    folder: folder.uid, limit: PAGE_SIZE, ...(after ? { cursor: after } : {}),
});

/** Whether another page was added. */
async function showMore ({ focus = false } = {}) {
    if ( more.disabled ) return false;
    const current = visit;
    const from = items.length;
    more.disabled = true;
    status.textContent = '';
    try {
        const page = await folderPage(trail.at(-1), cursor);
        if ( current !== visit ) return false;
        addPage(page);
        if ( focus ) grid.children[from]?.querySelector('button').focus();
        return true;
    } catch ( error ) {
        if ( current !== visit ) return false;
        viewer.close();
        if ( error.gone ) await start();
        else status.textContent = text('something_went_wrong');
        return false;
    } finally {
        // Another folder's button can be waiting for its own page.
        if ( current === visit ) more.disabled = false;
    }
}

function folderPath () {
    const list = element('ol', {}, ...trail.map((folder, at) => {
        if ( at < trail.length - 1 ) {
            const up = button('', folder.name, () => openFolder(trail.slice(0, at + 1), { push: true }));
            up.dir = 'auto';
            return element('li', {}, up);
        }
        const here = element('li', { textContent: folder.name, dir: 'auto' });
        here.setAttribute('aria-current', 'page');
        return here;
    }));
    const nav = element('nav', {}, list);
    nav.setAttribute('aria-label', text('public_link_folder_path'));
    return nav;
}

/** The folder on screen can't be used while another one loads. */
function setLoading (loading) {
    if ( loading ) main.setAttribute('aria-busy', 'true');
    else main.removeAttribute('aria-busy');
    grid.inert = more.inert = loading;
}

/** `push` adds a step to the browser's history, so Back returns here. */
async function openFolder (folders, { push = false, moveFocus = true } = {}) {
    const current = ++visit;
    more.disabled = false;
    setLoading(true);
    status.textContent = '';
    let page;
    try {
        page = await folderPage(folders.at(-1));
    } catch ( error ) {
        if ( current !== visit ) return;
        // A folder can go while the link still works.
        if ( error.gone && folders.length > 1 ) {
            if ( ! push ) history.replaceState(null, '');
            await start();
            if ( root ) status.textContent = text('public_link_folder_gone');
            return;
        }
        showFailure(error, () => openFolder(folders, { push }));
        return;
    }
    if ( current !== visit ) return;
    trail = folders;
    if ( push ) history.pushState({ root: root.uid, trail }, '');

    document.title = trail.at(-1).name;
    items = [];
    grid.replaceChildren();
    addPage(page);
    const heading = element('h1', { textContent: trail.at(-1).name, dir: 'auto', tabIndex: -1 });
    main.replaceChildren(
        element('header', {},
                        ...(trail.length > 1 ? [folderPath()] : []),
                        heading,
                        ...(root.expiresAt
                            ? [element('p', { className: 'public-link-details', textContent: until() })]
                            : [])),
        items.length || cursor
            ? grid
            : element('p', { className: 'public-link-empty', textContent: text('folder_empty') }),
        more,
    );
    setLoading(false);
    scrollTo(0, 0);
    if ( moveFocus ) heading.focus({ preventScroll: true });
}

// -- The link itself --

function showFailure (error, retry) {
    setLoading(false);
    const message = error.gone
        ? [
            element('h1', { textContent: text('public_link_dead_title') }),
            element('p', { textContent: text('public_link_dead_note') }),
        ]
        : [
            element('h1', { textContent: text('something_went_wrong') }),
            button('public-link-button', text('retry'), retry),
        ];
    const box = element('div', { className: 'public-link-message' }, ...message);
    box.setAttribute('role', 'alert');
    main.replaceChildren(box);
}

async function start () {
    const current = ++visit;
    root = undefined;
    let found;
    try {
        found = await read();
    } catch ( error ) {
        if ( current === visit ) showFailure(error, start);
        return;
    }
    if ( current !== visit ) return;
    root = found;
    document.title = root.name;
    if ( ! root.isDir ) return showFile();
    await openFolder(savedTrail(), { moveFocus: false });
}

const rootFolder = () => ({ uid: root.uid, name: root.name });

/** Where a reload or Back lands; history can hold another link's folders. */
const savedTrail = () => history.state?.root === root.uid
    ? [rootFolder(), ...history.state.trail.slice(1)]
    : [rootFolder()];

addEventListener('popstate', () => {
    if ( ! root?.isDir ) return;
    viewer.close();
    openFolder(savedTrail());
});

(async () => {
    document.documentElement.lang = intlLocale(await loadLocale(window.locale));
    more.textContent = text('public_link_show_more');
    closeButton.textContent = text('close');
    previousButton.textContent = text('previous');
    nextButton.textContent = text('next');
    viewerDownload.textContent = text('download');
    await start();
})();
