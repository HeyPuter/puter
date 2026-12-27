// @vitest-environment jsdom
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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jQuery from '../../../lib/jquery-3.6.1/jquery-3.6.1.min.js';

vi.mock('../../UIWindow.js', () => ({ default: vi.fn() }));
/** Draws the menu a mouse gets. */
const drawMenu = ({ items }) => {
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    menu.append(...items.filter(item => item !== '-').map(({ html, onClick }) => {
        const button = document.createElement('button');
        button.textContent = html;
        button.onclick = onClick;
        return button;
    }));
    document.body.append(menu);
    const drawn = {
        cancel: () => {
            menu.remove();
            drawn.onClose?.();
        },
    };
    return drawn;
};
vi.mock('../../UIContextMenu.js', () => ({ default: vi.fn(options => drawMenu(options)) }));
const listAllShared = vi.fn(async () => []);
vi.mock('../../../helpers/listAllShared.js', () => ({ default: () => listAllShared() }));
vi.mock('../../../helpers/generateFileContextMenu.js', () => ({ default: vi.fn(async () => [{ html: 'Download' }, '-', { html: 'Properties' }]) }));
vi.mock('../../../helpers/itemIcon.js', () => ({ default: vi.fn(async () => ({ image: 'icon.svg', type: 'icon' })) }));

globalThis.$ = jQuery;
globalThis.jQuery = jQuery;
globalThis.def = globalThis.def ?? (value => value);
globalThis.use = globalThis.use ?? (() => class {});
globalThis.html_encode = value => jQuery('<div>').text(value).html();
window.html_encode = globalThis.html_encode;
window.icons = {};
window.isMobile = {};
// Loaded by a script tag of the page.
window.SelectionArea = class {
    on () {
        return this;
    }
};
await import('../../../i18n/i18n.js');

const { default: TabFiles } = await import('../TabFiles.js');
const { default: UIContextMenu } = await import('../../UIContextMenu.js');
const { default: generateFileContextMenu } = await import('../../../helpers/generateFileContextMenu.js');
const { LibrarySearch } = await import('./LibrarySearch.js');
const { default: ContextMenuModal } = await import('../ContextMenu/ContextMenu.js');
const { showChangedFile } = await import('./fileChanged.js');
const { invalidate_shared_roots } = await import('../../../helpers/sharedAccess.js');

const FOLDER = '/alice/Photos';
const file = (name, extra = {}) => ({ uid: `u-${name}`, name, path: `${FOLDER}/${name}`, is_dir: false, size: 10, modified: 1, ...extra });
const settle = async () => {
    for ( let i = 0; i < 8; i++ ) await vi.advanceTimersByTimeAsync(1);
};

/** The Files tab on a page, before it starts. */
const showPage = (switches, fs, sockets = {}) => {
    for ( const plugin of ['droppable', 'draggable', 'dragster'] ) {
        $.fn[plugin] = function () {
            return this;
        };
    }
    Element.prototype.scrollIntoView ??= () => {};
    Object.assign(window, {
        gui_params: { file_library: switches },
        user: { username: 'alice', directories: {} },
        home_path: '/alice',
        trash_path: '/alice/Trash',
        shared_path: 'puter://shared',
        byte_format: bytes => `${bytes} B`,
        determine_website_url: () => null,
        global_element_id: 1,
        dashboard_nav_history: [FOLDER],
        dashboard_nav_history_current_position: 0,
        latest_selected_item: null,
        file_templates: [],
        refresh_trash_state: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        socket: { connected: true, on: (event, fn) => {
            sockets[event] = fn;
        } },
    });
    window.puter = globalThis.puter = { fs, kv: { get: vi.fn(async () => null), set: vi.fn(async () => true) } };
    document.body.innerHTML = `<div class="window">${TabFiles.html()}</div>`;
};

describe('search in the Files tab', () => {
    let search, searchCounts, held, folderRows, sockets;
    const names = () => $('.files .row.item').map((_, row) => row.getAttribute('data-name')).get();
    const selected = () => $('.files .row.item.selected').map((_, row) => row.getAttribute('data-name')).get();
    const box = () => document.querySelector('.library-search-input');
    const type = async (text) => {
        box().value = text;
        box().dispatchEvent(new Event('input'));
        await vi.advanceTimersByTimeAsync(610);
        await settle();
    };
    /** Answers from `all`, two at a time, in the order asked for. */
    const answerPages = (all) => {
        search.mockImplementation(async ({ cursor, limit, sortOrder }) => {
            const sorted = sortOrder === 'desc' ? [...all].reverse() : all;
            const from = Number(cursor ?? 0);
            const to = from + (limit === 50 ? 2 : limit);
            return { items: sorted.slice(from, to), ...(to < all.length ? { cursor: String(to) } : {}) };
        });
    };
    const select = (...wanted) => TabFiles.selectRowsWhere(row => wanted.includes(row.getAttribute('data-name')));
    /** Edits what is selected through its menu, and says what the dialog counts and what went out. */
    const editSelection = async (change) => {
        const items = await TabFiles.generateMultiSelectContextMenu($('.files .row.selected').get());
        items.find(item => item.html === 'Edit details').onClick();
        const counted = $('.library-dialog-subtitle').text();
        document.querySelector('.library-bulk-tags input').value = change;
        $('.library-bulk-dialog .dashboard-dialog-btn-primary')[0].click();
        await settle();
        return { counted, uids: puter.fs.setMetadata.mock.calls.at(-1)[0].uids };
    };
    const listed = () => search.mock.calls.map(([params]) => params);
    const counted = () => searchCounts.mock.calls.map(([params]) => params);
    const status = () => $('.library-status').text();
    const filterRows = key => $(`[data-filter="${key}"] .library-filter-option`).map((_, option) => option.textContent).get();
    /** Counts that are answered by hand, oldest first. */
    const holdCounts = () => {
        searchCounts.mockImplementation(params => new Promise(resolve => held.push({ params, resolve })));
    };
    const collection = (...values) => ({ name: 'collection', type: 'text', values: values.map(([value, count]) => ({ value, count })) });

    beforeEach(async () => {
        vi.useFakeTimers();
        search = vi.fn(async () => ({ items: [file('boat.jpg'), file('deep.jpg', { path: `${FOLDER}/2024/deep.jpg` })] }));
        searchCounts = vi.fn(async ({ fields }) => ({ total: 2, fields: (fields ?? ['collection']).map(name => ({ name, type: 'text', values: [] })) }));
        held = [];
        folderRows = [file('one.txt'), file('two.txt')];
        sockets = {};
        showPage({ metadata: true }, {
            search,
            searchCounts,
            readdir: vi.fn(async () => folderRows),
            getMetadata: vi.fn(async () => ({ values: {}, embedded: [] })),
            setMetadata: vi.fn(async ({ uids }) => uids.map(uid => ({ uid, values: {} }))),
        }, sockets);
        Object.assign(TabFiles, {
            $el_window: $('.window'),
            currentPath: null,
            renderingDirectory: false,
            refreshInFlight: false,
            trashedNames: new Map(),
            currentView: 'list',
            sortColumn: 'name',
            sortDirection: 'asc',
            columnWidths: { name: null, sharedBy: 160, size: 100, modified: 120 },
            selectModeActive: false,
            previewOpen: false,
            _creatingItem: 0,
            deferredAdds: [],
        });
        TabFiles.librarySearch = new LibrarySearch(TabFiles);
        await TabFiles.renderDirectory(FOLDER);
        expect(names()).toEqual(['one.txt', 'two.txt']);
    });

    afterEach(async () => {
        // Those left hanging would keep the next test's waiting.
        searchCounts.mockResolvedValue({ fields: [] });
        for ( const { resolve } of held ) resolve({ fields: [] });
        await settle();
        TabFiles.librarySearch = null;
        vi.useRealTimers();
    });

    it('waits for a pause in typing, and searches the folder on screen', async () => {
        answerPages([file('boat.jpg'), file('deep.jpg', { path: `${FOLDER}/2024/deep.jpg` }), file('sea.jpg')]);
        searchCounts.mockResolvedValue({ total: 3, fields: [] });
        for ( const text of ['b', 'bo', 'boa'] ) {
            box().value = text;
            box().dispatchEvent(new Event('input'));
            await vi.advanceTimersByTimeAsync(100);
        }
        expect(search).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        expect(listed()).toEqual([expect.objectContaining({ query: 'boa', path: FOLDER, sortBy: 'name', sortOrder: 'asc' })]);
        expect(names()).toEqual(['boat.jpg', 'deep.jpg']);
        expect($('.item-location').map((_, cell) => cell.textContent).get()).toEqual(['Photos', '2024']);
        // Counted only once typing has settled.
        expect(counted()).toEqual([]);
        box().value = 'boat';
        box().dispatchEvent(new Event('input'));
        await vi.advanceTimersByTimeAsync(590);
        expect(counted()).toEqual([]);
        await vi.advanceTimersByTimeAsync(20);
        // Only the total, as the filters aren't open.
        expect(counted()).toEqual([{ query: 'boat', path: FOLDER, fields: [] }]);
        expect(status()).toBe('3 results');
        expect($('.files-footer-item-count').text()).toBe('3 items');
    });

    describe('counting', () => {
        beforeEach(() => search.mockResolvedValue({ items: [file('boat.jpg'), file('deep.jpg')], cursor: 'next' }));

        const isCounting = () => document.querySelector('.library-status').classList.contains('is-loading');
        const openFilters = async () => {
            document.querySelector('.library-filter-btn').click();
            await settle();
        };
        const answer = async (reply) => {
            held.shift().resolve(reply);
            await settle();
        };

        it('comes after the results, which never wait for it', async () => {
            holdCounts();
            await type('boat');
            expect(names()).toEqual(['boat.jpg', 'deep.jpg']);
            expect(held.map(({ params }) => params)).toEqual([{ query: 'boat', path: FOLDER, fields: [] }]);
            expect([status(), isCounting()]).toEqual(['', true]);
            await answer({ total: 1234, fields: [] });
            expect([status(), isCounting()]).toEqual(['1,234 results', false]);
        });

        it('fills in the total and the filters each on their own', async () => {
            holdCounts();
            await openFilters();
            await answer({ fields: [collection(['Hills', 5], ['Harbour', 1]), { name: 'kind', type: 'text', values: [] }, { name: 'tags', type: 'list', values: [] }] });
            await type('boat');
            expect(names()).toEqual(['boat.jpg', 'deep.jpg']);
            const isLoading = () => document.querySelector('[data-filter="collection"]').classList.contains('is-loading');
            expect(isLoading()).toBe(true);
            expect(filterRows('collection')).toEqual(['Hills5', 'Harbour1']);

            const [total, fields] = held.splice(0);
            expect([total.params.fields, fields.params.fields]).toEqual([[], undefined]);
            fields.resolve({ fields: [collection(['Harbour', 1])] });
            await settle();
            expect(isLoading()).toBe(false);
            // Another search, so with the values that one has.
            expect(filterRows('collection')).toEqual(['Harbour1']);
            expect(isCounting()).toBe(true);
            // What wasn't among the most used is asked for by name.
            expect(held.map(({ params }) => params.fields)).toEqual([['kind', 'tags']]);
            total.resolve({ total: 12, fields: [] });
            await settle();
            expect(status()).toBe('12 results');
        });

        it('drops what comes for an older search', async () => {
            holdCounts();
            await type('boat');
            await type('deep');
            const [older, newer] = held;
            older.resolve({ total: 99, fields: [] });
            await settle();
            expect(status()).toBe('');
            newer.resolve({ total: 2, fields: [] });
            await settle();
            expect(status()).toBe('2 results');
        });

        it('leaves filtering by a typed value when a field couldn’t be counted', async () => {
            searchCounts.mockImplementation(async ({ fields }) => {
                if ( fields?.length === 0 ) return { total: 2, fields: [] };
                return { fields: [] };
            });
            await openFilters();
            const typed = document.querySelector('[data-filter="tags"] .library-input');
            typed.value = 'sea';
            typed.dispatchEvent(new Event('change'));
            await settle();
            expect(listed().at(-1).where).toEqual({ tags: ['sea'] });
            expect($('.library-chip-label').text()).toBe('Tags: sea');
            expect(document.querySelector('[data-filter="tags"] input[data-value="sea"]').checked).toBe(true);
        });

        it('suggests values for a filter from the search on screen', async () => {
            searchCounts.mockImplementation(async ({ fields, valuePrefix }) => {
                if ( valuePrefix ) return { fields: [{ name: fields[0], type: 'list', values: [{ value: 'Sea', count: 2 }] }] };
                return { fields: [] };
            });
            await type('jpg');
            await openFilters();
            const typed = document.querySelector('[data-filter="tags"] .library-input');
            const enter = async (value) => {
                typed.value = value;
                typed.dispatchEvent(new InputEvent('input', { inputType: 'insertText' }));
                await vi.advanceTimersByTimeAsync(150);
                await settle();
            };
            await enter('se');
            expect(counted().at(-1)).toEqual({ query: 'jpg', path: FOLDER, fields: ['tags'], valuePrefix: 'se' });
            const offered = () => [...document.getElementById(typed.getAttribute('list')).children].map(option => option.value);
            expect(offered()).toEqual(['Sea']);
            searchCounts.mockRejectedValue({ message: 'down' });
            await enter('sea');
            expect(offered()).toEqual([]);
        });

        it('keeps picked filters on screen while counts load', async () => {
            holdCounts();
            await openFilters();
            await answer({ fields: [collection(['Hills', 5])] });
            document.querySelector('[data-filter="collection"] input').click();
            await settle();
            expect($('.library-chip-label').text()).toBe('Collection: Hills');
            expect(document.querySelector('[data-filter="collection"] input').checked).toBe(true);
            expect(filterRows('collection')).toEqual(['Hills5']);
        });

        it('says how many there are at least when the total takes too long', async () => {
            search.mockResolvedValue({ items: [file('a.jpg'), file('b.jpg')], cursor: 'next' });
            searchCounts.mockResolvedValue({ fields: [] });
            await type('jpg');
            expect(status()).toBe('2+ results');
        });

        it('isn’t needed for results that are all on screen', async () => {
            search.mockResolvedValue({ items: [file('a.jpg'), file('b.jpg')] });
            await type('jpg');
            expect(counted()).toEqual([]);
            expect([status(), isCounting()]).toEqual(['2 results', false]);
            expect($('.files-footer-item-count').text()).toBe('2 items');
        });

        it('starts over for what was typed just before a re-sort', async () => {
            searchCounts.mockImplementation(async ({ query }) => ({ total: query === 'boat' ? 87 : 12, fields: [] }));
            await type('boat');
            expect(status()).toBe('87 results');
            box().value = 'deep';
            box().dispatchEvent(new Event('input'));
            TabFiles.handleSort('size');
            await settle();
            expect(listed().at(-1)).toMatchObject({ query: 'deep', sortBy: 'size' });
            expect(status()).toBe('');
            await vi.advanceTimersByTimeAsync(610);
            expect(counted().at(-1).query).toBe('deep');
            expect(status()).toBe('12 results');
        });

        it('doesn’t count again for another order', async () => {
            await type('jpg');
            const before = counted().length;
            TabFiles.handleSort('size');
            await settle();
            expect(listed().at(-1).sortBy).toBe('size');
            expect(counted()).toHaveLength(before);
            expect(status()).toBe('2 results');
        });

        it('starts over with the filters of another folder', async () => {
            searchCounts.mockImplementation(async ({ path }) => ({ fields: path === FOLDER ? [collection(['Hills', 5])] : [] }));
            await openFilters();
            expect(filterRows('collection')).toEqual(['Hills5']);
            await TabFiles.renderDirectory('/alice/Docs');
            await settle();
            expect(document.querySelector('[data-filter="collection"]')).toBeNull();
            expect(counted().at(-1).path).toBe('/alice/Docs');
        });
    });

    describe('in a folder of someone who doesn’t have search', () => {
        const REFUSED = { code: 'not_enabled', message: 'Not found' };
        const openFilters = async () => {
            document.querySelector('.library-filter-btn').click();
            await settle();
        };
        const isPanelOpen = () => ! document.querySelector('.library-filters').hidden;

        beforeEach(() => {
            search.mockImplementation(async ({ path }) => {
                if ( path ) throw REFUSED;
                return { items: [file('boat.jpg')] };
            });
            searchCounts.mockImplementation(async ({ path }) => {
                if ( path ) throw REFUSED;
                return { total: 1, fields: [] };
            });
        });

        it('says so once, without asking again, and still searches everything', async () => {
            await type('boat');
            expect($('.library-notice').text()).toBe('Search isn’t available here.');
            expect($('.library-notice button')).toHaveLength(0);
            expect(status()).toBe('');
            await type('boats');
            expect($('.library-notice').text()).toBe('Search isn’t available here.');
            expect([listed(), counted()].map(calls => calls.length)).toEqual([1, 0]);

            document.querySelectorAll('.library-scope-btn')[1].click();
            await vi.advanceTimersByTimeAsync(610);
            await settle();
            expect(names()).toEqual(['boat.jpg']);
            expect(status()).toBe('1 result');
        });

        it('closes the filters again, and says why while the folder is on screen', async () => {
            await openFilters();
            expect(isPanelOpen()).toBe(false);
            expect(status()).toBe('Search isn’t available here.');
            expect(names()).toEqual(['one.txt', 'two.txt']);
            await openFilters();
            expect(isPanelOpen()).toBe(false);
            expect(counted()).toHaveLength(1);

            await TabFiles.renderDirectory('/alice');
            expect(document.querySelector('.library-bar').hidden).toBe(true);
        });
    });

    describe('pages with nothing on them', () => {
        const hold = () => {
            const pages = [];
            search.mockImplementation(({ cursor }) => new Promise(resolve => pages.push({ cursor, resolve })));
            return pages;
        };
        const notice = () => $('.library-notice span:not([aria-hidden])').text();
        const press = text => $('.library-link-btn').filter((_, node) => node.textContent === text)[0].click();

        it('go on by themselves, saying so, and count meanwhile', async () => {
            await type('boat');
            const pages = hold();
            await type('deep');
            expect(names()).toEqual(['boat.jpg', 'deep.jpg']);
            pages[0].resolve({ items: [], cursor: '1' });
            await settle();
            expect(names()).toEqual([]);
            expect(notice()).toBe('Still searching…');
            const stop = $('.library-notice button')[0];
            stop.focus();
            pages[1].resolve({ items: [], cursor: '2' });
            await settle();
            // The same button, with the focus where it was.
            expect($('.library-notice button')[0]).toBe(stop);
            expect(document.activeElement).toBe(stop);
            expect(pages.map(({ cursor }) => cursor)).toEqual([undefined, '1', '2']);
            await vi.advanceTimersByTimeAsync(600);
            expect(counted().at(-1).query).toBe('deep');
            pages[2].resolve({ items: [file('deep.jpg')] });
            await settle();
            expect(names()).toEqual(['deep.jpg']);
            expect(document.querySelector('.library-notice')).toBeNull();
            expect(document.activeElement).toBe(document.querySelector('.files'));
        });

        it('end when the count finds nothing either', async () => {
            const pages = hold();
            holdCounts();
            await type('rare');
            pages[0].resolve({ items: [], cursor: '1' });
            await settle();
            expect($('.files-footer-item-count').text()).toBe('');
            held[0].resolve({ total: 0, fields: [] });
            await settle();
            expect(document.querySelector('.library-notice')).toBeNull();
            expect($('.files-empty-notice').text()).toBe('No files match.');
            expect(status()).toBe('0 results');
            expect($('.files-footer-item-count').text()).toBe('0 items');
        });

        it('can be stopped, and gone on with', async () => {
            const pages = hold();
            await type('rare');
            pages[0].resolve({ items: [], cursor: '1' });
            await settle();
            press('Stop');
            expect(notice()).toBe('Stopped searching. Nothing found so far.');
            pages[1].resolve({ items: [file('late.jpg')] });
            await settle();
            expect(names()).toEqual([]);
            expect(pages).toHaveLength(2);
            press('Keep searching');
            expect(notice()).toBe('Still searching…');
            pages[2].resolve({ items: [file('rare.jpg')] });
            await settle();
            expect(pages[2].cursor).toBe('1');
            expect(names()).toEqual(['rare.jpg']);
        });

        it('are said to be searched after the results there are', async () => {
            const pages = hold();
            await type('rare');
            pages[0].resolve({ items: [file('rare.jpg')], cursor: '1' });
            await settle();
            const more = TabFiles.librarySearch.loader.more();
            pages[1].resolve({ items: [], cursor: '2' });
            await settle();
            expect(names()).toEqual(['rare.jpg']);
            expect($('.library-results-tail').text()).toBe('Still searching…Stop');
            press('Stop');
            pages[2].resolve({ items: [file('late.jpg')] });
            await more;
            expect($('.library-results-tail').text()).toBe('Stopped searching.Keep searching');
            expect(names()).toEqual(['rare.jpg']);
        });
    });

    it('puts the folder back as it was when cleared', async () => {
        const row = $('.files .row.item')[1];
        row.classList.add('selected');
        await type('boat');
        box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect($('.files .row.item')[1]).toBe(row);
        expect(selected()).toEqual(['two.txt']);
        expect(box().value).toBe('');
        expect(document.querySelector('.library-searching')).toBeNull();
        expect(puter.fs.readdir).toHaveBeenCalledTimes(1);
    });

    it('leaves nothing behind when the box is emptied by hand', async () => {
        await type('boat');
        expect(status()).toBe('2 results');
        await type('');
        expect(names()).toEqual(['one.txt', 'two.txt']);
        expect([status(), document.querySelector('.library-bar').hidden]).toEqual(['', true]);
    });

    it('is not replaced by live events or refreshes, which the folder catches up on after', async () => {
        await type('boat');
        folderRows = [...folderRows, file('three.txt')];
        await TabFiles.renderDirectory(FOLDER, { consistency: 'strong' });
        await TabFiles.refreshKeepingSelection({ skipNavHistory: true });
        sockets['item.added'](file('three.txt'));
        expect(names()).toEqual(['boat.jpg', 'deep.jpg']);
        expect(puter.fs.readdir).toHaveBeenCalledTimes(1);

        TabFiles.librarySearch.close();
        await settle();
        expect(names()).toEqual(['one.txt', 'three.txt', 'two.txt']);
    });

    it('ends when another folder is opened', async () => {
        await type('boat');
        puter.fs.readdir.mockResolvedValue([file('x.txt', { path: '/alice/Docs/x.txt' })]);
        await TabFiles.renderDirectory('/alice/Docs');
        expect(names()).toEqual(['x.txt']);
        expect(box().value).toBe('');
        expect(TabFiles.librarySearch.active).toBe(false);
        expect(document.querySelector('.files-tab').classList.contains('shared-view')).toBe(false);
    });

    it('opens a result’s folder with the result selected', async () => {
        await type('boat');
        puter.fs.readdir.mockResolvedValue([file('deep.jpg', { path: `${FOLDER}/2024/deep.jpg` })]);
        const row = $('.files .row.item')[1];
        const items = await TabFiles.generateContextMenuItems(row, $(row).data('fsentry'));
        expect(items.map(item => item.html ?? item)).toEqual(['Download', 'Show in folder', 'Edit details', '-', 'Properties']);
        await items[1].onClick();
        expect(TabFiles.currentPath).toBe(`${FOLDER}/2024`);
        expect(selected()).toEqual(['deep.jpg']);
    });

    it('lets go of selected results that aren’t on screen after a re-sort', async () => {
        answerPages(['a', 'b', 'c', 'd', 'e'].map(name => file(name)));
        await type('jpg');
        expect(names()).toEqual(['a', 'b']);
        select('a', 'b');
        TabFiles.handleSort('name');
        await settle();
        expect(names()).toEqual(['e', 'd']);
        expect(selected()).toEqual([]);

        // Selected while the next page is on its way.
        const { loader } = TabFiles.librarySearch;
        const more = loader.more();
        select('e', 'd');
        await more;
        expect(names()).toEqual(['e', 'd', 'c', 'b']);
        await loader.more();
        expect(selected()).toEqual(['e', 'd']);
        expect($('.files-footer-selected-items').text()).toBe('2 items selected · 20 B');
        expect(await editSelection('pier')).toEqual({ counted: '2 items', uids: ['u-e', 'u-d'] });
    });

    describe('another search', () => {
        const HELD = [file('x.jpg'), file('y.jpg')];
        let answer;
        const hold = () => search.mockImplementation(() => new Promise(resolve => {
            answer = async () => {
                resolve({ items: HELD });
                await settle();
            };
        }));
        const openMenu = async (name) => {
            const row = $(`.files .row.item[data-name="${name}"]`)[0];
            await TabFiles.openRowMenu(row, $(row).data('fsentry'), { byTouch: true });
        };
        const menuItem = text => $('.context-menu-modal-dialog button').filter((_, node) => node.textContent.trim() === text)[0];
        const bulkDialog = () => document.querySelector('.library-bulk-dialog');
        const isBarVisible = () => document.querySelector('.files-selection-actions').classList.contains('visible');

        beforeEach(async () => {
            await type('boat');
            select('boat.jpg', 'deep.jpg');
            hold();
        });

        it('lets go of the selection, and closes the menu open for it', async () => {
            await openMenu('boat.jpg');
            const edit = menuItem('Edit details');
            await type('pier');
            expect(names()).toEqual(['boat.jpg', 'deep.jpg']);
            expect(selected()).toEqual([]);
            expect($('.files-footer-selected-items').css('display')).toBe('none');
            edit.click();
            expect(bulkDialog()).toBeNull();
            expect(document.querySelector('.context-menu-modal-backdrop')).toBeNull();
            await answer();
            expect([names(), selected()]).toEqual([['x.jpg', 'y.jpg'], []]);
        });

        it('opens nothing for the rows it is about to replace', async () => {
            TabFiles.selectModeActive = true;
            TabFiles.updateFooterStats();
            expect(isBarVisible()).toBe(true);
            await type('pier');
            select('boat.jpg', 'deep.jpg');
            expect(isBarVisible()).toBe(false);
            await openMenu('boat.jpg');
            expect(menuItem('Edit details')).toBeUndefined();
            // Opened as the results come in.
            const opening = openMenu('boat.jpg');
            await answer();
            await opening;
            expect(menuItem('Edit details')).toBeUndefined();
            select('x.jpg', 'y.jpg');
            expect(isBarVisible()).toBe(true);
            TabFiles.selectModeActive = false;
            await openMenu('x.jpg');
            expect(menuItem('Edit details')).toBeDefined();
        });

        it('waits while a dialog is open for the selection', async () => {
            await openMenu('boat.jpg');
            await vi.advanceTimersByTimeAsync(200);
            menuItem('Edit details').click();
            await settle();
            const asked = listed().length;
            await type('pier');
            expect($('.library-dialog-subtitle').text()).toBe('2 items');
            expect([listed().length, selected()]).toEqual([asked, ['boat.jpg', 'deep.jpg']]);
            bulkDialog().querySelector('.dashboard-dialog-close').click();
            await vi.advanceTimersByTimeAsync(1000);
            await answer();
            expect(names()).toEqual(['x.jpg', 'y.jpg']);
        });
    });

    describe('the menu of rows', () => {
        /** The ways to open it, as a mouse has them. */
        const WAYS = [
            ['a right-click', row => $(row).trigger('contextmenu')],
            ['the ⋯ button', row => row.querySelector('.item-more').click()],
        ];
        const SHARED = '/bob/Team';
        const shared = name => file(name, { path: `${SHARED}/${name}` });
        const rowOf = name => $(`.files .row.item[data-name="${name}"]`)[0];
        const only = (...wanted) => {
            $('.files .row.selected').removeClass('selected');
            select(...wanted);
        };
        const entry = text => [...document.querySelectorAll('.context-menu button')].find(node => node.textContent === text);
        let answerShares;

        beforeEach(async () => {
            window.zipItems = vi.fn();
            listAllShared.mockImplementation(() => new Promise(resolve => {
                answerShares = async () => {
                    resolve([{ path: SHARED, mode: 'write', name: 'Team' }]);
                    await settle();
                };
            }));
            invalidate_shared_roots();
            search.mockResolvedValue({ items: ['a', 'b', 'c'].map(shared) });
            await type('x');
            only('a', 'b');
        });
        afterEach(() => {
            listAllShared.mockResolvedValue([]);
            invalidate_shared_roots();
        });

        it.each(WAYS)('doesn’t open by %s once others are selected', async (_way, open) => {
            open(rowOf('a'));
            await settle();
            only('a', 'c');
            await answerShares();
            expect(document.querySelector('.context-menu')).toBeNull();
            // Two right-clicks at once count as one.
            await vi.advanceTimersByTimeAsync(500);
            open(rowOf('a'));
            await settle();
            entry('Edit details').click();
            document.querySelector('.library-bulk-tags input').value = 'pier';
            $('.library-bulk-dialog .dashboard-dialog-btn-primary')[0].click();
            await settle();
            expect(puter.fs.setMetadata.mock.calls.map(([{ uids }]) => uids)).toEqual([['u-a', 'u-c']]);
        });

        it.each(WAYS)('opened by %s, does nothing once others are selected', async (_way, open) => {
            open(rowOf('a'));
            await answerShares();
            const [edit, download] = [entry('Edit details'), entry('Download')];
            only('a', 'c');
            edit.click();
            download.click();
            expect(document.querySelector('.library-bulk-dialog')).toBeNull();
            expect(window.zipItems).not.toHaveBeenCalled();
            only('b', 'a');
            download.click();
            expect(window.zipItems).toHaveBeenCalledTimes(1);
        });

        it.each(WAYS)('opened by %s, closes once others are selected', async (_way, open) => {
            open(rowOf('a'));
            await answerShares();
            TabFiles.updateFooterStats();
            expect(entry('Download')).toBeDefined();
            $('.files .row.item').addClass('selected');
            TabFiles.updateFooterStats();
            await settle();
            expect(entry('Download')).toBeUndefined();
        });

        it('only opens for the row asked for last, and goes with it', async () => {
            only();
            $(rowOf('a')).trigger('contextmenu');
            await vi.advanceTimersByTimeAsync(500);
            $(rowOf('b')).trigger('contextmenu');
            await answerShares();
            expect(document.querySelectorAll('.context-menu')).toHaveLength(1);
            const [[made]] = vi.mocked(generateFileContextMenu).mock.calls.slice(-1);
            expect(made.fsentry.name).toBe('b');
            TabFiles.librarySearch.redraw();
            await settle();
            expect(document.querySelector('.context-menu')).toBeNull();
        });

        it.each([['mouse', false], ['touch', true]])('keeps nothing of one that was closed (%s)', async (_by, byTouch) => {
            const opening = TabFiles.openRowMenu(rowOf('a'), $(rowOf('a')).data('fsentry'), { byTouch, position: { left: 0, top: 0 } });
            await answerShares();
            await opening;
            const { rowMenu } = TabFiles.librarySearch;
            expect(rowMenu.open).not.toBeNull();
            if ( byTouch ) document.querySelector('.context-menu-modal-backdrop').click();
            else vi.mocked(UIContextMenu).mock.results.at(-1).value.cancel();
            await vi.advanceTimersByTimeAsync(300);
            expect(rowMenu.open).toBeNull();
        });

        it.each(WAYS)('opened by %s, goes with the rows, and other menus stay', async (_way, open) => {
            const elsewhere = drawMenu({ items: [{ html: 'Other' }] });
            const sheet = new ContextMenuModal();
            open(rowOf('a'));
            await answerShares();
            sheet.show([{ html: 'Sidebar' }], document.body.getBoundingClientRect());
            expect(entry('Edit details')).toBeDefined();
            TabFiles.librarySearch.redraw();
            await vi.advanceTimersByTimeAsync(300);
            expect(entry('Edit details')).toBeUndefined();
            expect(entry('Other')).toBeDefined();
            expect(document.querySelector('.context-menu-modal-dialog').textContent).toContain('Sidebar');
            sheet.close();
            elsewhere.cancel();
            await vi.advanceTimersByTimeAsync(300);
        });

        it('goes with the rows on a touch screen, however often it was asked for', async () => {
            const row = rowOf('a');
            // One long-press can be two events.
            const asked = [1, 2].map(() => TabFiles.openRowMenu(row, $(row).data('fsentry'), { byTouch: true }));
            await answerShares();
            await Promise.all(asked);
            expect(document.querySelectorAll('.context-menu-modal-dialog')).toHaveLength(1);
            TabFiles.librarySearch.redraw();
            await vi.advanceTimersByTimeAsync(300);
            expect(document.querySelector('.context-menu-modal-dialog')).toBeNull();
        });
    });

    it('leaves the menu of a selection open when the folder is listed again, unless a file is gone or moved', async () => {
        const isMenuOpen = () => document.querySelector('.context-menu') !== null;
        select('one.txt', 'two.txt');
        let list;
        puter.fs.readdir.mockImplementation(() => new Promise(resolve => {
            list = resolve;
        }));
        let refreshing = TabFiles.refreshKeepingSelection();
        $('.files .row.item').first().trigger('contextmenu');
        await settle();
        expect(isMenuOpen()).toBe(true);
        list(folderRows);
        await refreshing;
        await settle();
        expect([isMenuOpen(), selected()]).toEqual([true, ['one.txt', 'two.txt']]);
        const [one, two] = folderRows;
        const other = file('one.txt', { uid: 'u-other' });
        for ( const [next, stillSelected] of [
            [[{ ...one, name: 'was-one.txt', path: `${FOLDER}/was-one.txt` }, two, other], ['two.txt', 'was-one.txt']],
            [[two, other], ['two.txt']],
        ] ) {
            if ( ! isMenuOpen() ) {
                $('.files .row.item.selected').first().trigger('contextmenu');
                await settle();
            }
            expect(isMenuOpen()).toBe(true);
            refreshing = TabFiles.refreshKeepingSelection();
            list(next);
            await refreshing;
            await settle();
            expect([isMenuOpen(), selected()]).toEqual([false, stillSelected]);
            await vi.advanceTimersByTimeAsync(500);
        }
    });

    it('keeps the place and the selection in another order or view', async () => {
        const all = ['a', 'b', 'c', 'd', 'e', 'f'].map(name => file(name));
        answerPages(all);
        searchCounts.mockResolvedValue({ total: 6, fields: [] });
        await type('jpg');
        await TabFiles.librarySearch.loader.more();
        expect(names()).toEqual(['a', 'b', 'c', 'd']);
        select('b', 'd');
        const { rowIcon } = TabFiles;
        let release;
        const held = new Promise(resolve => {
            release = resolve;
        });
        TabFiles.rowIcon = async (...args) => {
            await held;
            return rowIcon.apply(TabFiles, args);
        };
        TabFiles.handleSort('name');
        await settle();
        TabFiles.rowIcon = rowIcon;
        expect(listed().at(-1).sortOrder).toBe('desc');
        // Changed while the rows of the new order are being drawn.
        select('d', 'c');
        const files = document.querySelector('.files');
        files.scrollTop = 120;
        release();
        await settle();
        expect(names()).toEqual(['f', 'e', 'd', 'c']);
        expect(selected()).toEqual(['d', 'c']);
        expect(files.scrollTop).toBe(120);

        TabFiles.setView('grid');
        await settle();
        expect(selected()).toEqual(['d', 'c']);
        expect(status()).toBe('6 results');
    });

    it('drops a re-sort that another search has overtaken', async () => {
        await type('jpg');
        const { rowIcon } = TabFiles;
        const releases = [];
        TabFiles.rowIcon = vi.fn(async (...args) => {
            await new Promise(resolve => releases.push(resolve));
            return rowIcon.apply(TabFiles, args);
        });
        TabFiles.handleSort('name');
        await settle();
        TabFiles.rowIcon = rowIcon;
        search.mockResolvedValue({ items: [file('x.jpg'), file('y.jpg')] });
        await type('xy');
        releases.forEach(resolve => resolve());
        await settle();
        expect(names()).toEqual(['x.jpg', 'y.jpg']);
    });

    describe('after a change made here', () => {
        const edit = async () => {
            select('b');
            const row = $('.files .row.item.selected')[0];
            const items = await TabFiles.generateContextMenuItems(row, $(row).data('fsentry'));
            items.find(item => item.html === 'Edit details').onClick();
        };

        it('searches again once the dialog is closed, keeping the place and what still matches', async () => {
            answerPages(['a', 'b', 'c', 'd'].map(name => file(name)));
            await type('jpg');
            await TabFiles.librarySearch.loader.more();
            puter.fs.stat = vi.fn(async () => file('b'));
            await edit();
            select('b', 'c');
            const files = document.querySelector('.files');
            files.scrollTop = 80;
            // `b` lost the tag that was searched for.
            answerPages(['a', 'c', 'd'].map(name => file(name)));
            const asked = listed().length;
            TabFiles.librarySearch.refreshSoon();
            await vi.advanceTimersByTimeAsync(5000);
            expect(listed()).toHaveLength(asked);
            document.querySelector('.item-props-close').click();
            await vi.advanceTimersByTimeAsync(2000);
            await settle();
            expect(names()).toEqual(['a', 'c', 'd']);
            expect(selected()).toEqual(['c']);
            expect(files.scrollTop).toBe(80);
            expect([status(), $('.files-footer-item-count').text()]).toEqual(['3 results', '3 items']);
        });

        it('counts again when the results were sorted meanwhile', async () => {
            answerPages(['a', 'b', 'c', 'd', 'e'].map(name => file(name)));
            searchCounts.mockResolvedValue({ total: 5, fields: [] });
            await type('jpg');
            expect(status()).toBe('5 results');
            answerPages(['a', 'c', 'd', 'e'].map(name => file(name)));
            searchCounts.mockResolvedValue({ total: 4, fields: [] });
            TabFiles.librarySearch.refreshSoon();
            await vi.advanceTimersByTimeAsync(500);
            TabFiles.handleSort('name');
            await settle();
            expect(names()).toEqual(['e', 'd']);
            await vi.advanceTimersByTimeAsync(2000);
            await settle();
            expect([names(), status()]).toEqual([['e', 'd'], '4 results']);
        });

        it('says when nothing matches any more', async () => {
            search.mockResolvedValue({ items: [file('a')] });
            await type('jpg');
            search.mockResolvedValue({ items: [] });
            TabFiles.librarySearch.refreshSoon();
            await vi.advanceTimersByTimeAsync(2000);
            await settle();
            expect([names(), status()]).toEqual([[], '0 results']);
        });

        it('lists the folder behind the results again, which has the old contents too', async () => {
            window.dashboard_object = TabFiles;
            await type('boat');
            showChangedFile(file('two.txt', { size: 99 }));
            folderRows = [file('one.txt'), file('two.txt', { size: 99 })];
            TabFiles.librarySearch.close();
            await settle();
            expect($('.files .row.item[data-name="two.txt"]').attr('data-size')).toBe('99');
            delete window.dashboard_object;
        });
    });

    it('edits the selected results, folders too', async () => {
        search.mockResolvedValue({ items: [file('a.jpg'), file('b.jpg'), file('Sub', { is_dir: true })] });
        await type('x');
        TabFiles.selectRowsWhere(() => true);
        const items = await TabFiles.generateMultiSelectContextMenu($('.files .row.selected').get());
        items.find(item => item.html === 'Edit details').onClick();
        expect($('.library-dialog-subtitle').text()).toBe('3 items');
        expect($('.library-bulk-dialog').text()).toContain('A folder’s details are its own');
    });

    it('edits results by the fields they have', async () => {
        search.mockImplementation(async ({ customMetadata }) => ({ items: ['a', 'b'].map(name => file(name, customMetadata ? { customMetadata: { AssetID: 4 } } : {})) }));
        await type('x');
        select('a', 'b');
        const items = await TabFiles.generateMultiSelectContextMenu($('.files .row.selected').get());
        items.find(item => item.html === 'Edit details').onClick();
        $('.library-add-field button')[0].click();
        const [nameBox] = document.querySelectorAll('.library-field-form input');
        nameBox.value = 'asset id';
        nameBox.dispatchEvent(new Event('input'));
        document.querySelector('.library-field-form .library-field-control').value = '7';
        $('.library-bulk-dialog .dashboard-dialog-btn-primary')[0].click();
        await settle();
        expect(puter.fs.setMetadata.mock.calls[0][0].changes).toEqual({ AssetID: 7 });
    });

    it('searches everything without a path', async () => {
        await type('boat');
        const [, everything] = document.querySelectorAll('.library-scope-btn');
        everything.click();
        await settle();
        expect(listed().at(-1).path).toBeUndefined();
        expect(everything.getAttribute('aria-pressed')).toBe('true');
    });

    it('filters by the fields in use, with chips to take filters off again', async () => {
        search.mockResolvedValue({ items: [file('boat.jpg')] });
        searchCounts.mockResolvedValue({ total: 1, fields: [collection(['Harbour', 1])] });
        document.querySelector('.library-filter-btn').click();
        await settle();
        // The folder stays while there's nothing to look for.
        expect(names()).toEqual(['one.txt', 'two.txt']);
        document.querySelector('[data-filter="collection"] input').click();
        await settle();
        expect(listed().at(-1)).toMatchObject({ query: '', path: FOLDER, where: { collection: ['Harbour'] } });
        expect(names()).toEqual(['boat.jpg']);

        const chip = document.querySelector('.library-chip');
        chip.focus();
        chip.click();
        await settle();
        expect(names()).toEqual(['one.txt', 'two.txt']);
        expect(document.activeElement).toBe(document.querySelector('.library-filter-btn'));
    });

    it('says when files are still being indexed, and when nothing matches', async () => {
        search.mockResolvedValue({ items: [], indexing: true });
        searchCounts.mockResolvedValue({ total: 0, fields: [] });
        await type('boat');
        expect($('.library-status').text()).toBe('Still indexing, some files may be missing.');
        expect($('.files-empty-notice').text()).toBe('No files match.');
    });

    it('says when some of what is shared was left out', async () => {
        search.mockResolvedValue({ items: [file('boat.jpg')], sharesOmitted: true });
        searchCounts.mockResolvedValue({ total: 1, fields: [] });
        await type('boat');
        expect($('.library-status').text()).toBe('1 result, some shared items left out');
    });

    it('offers another try when the search fails', async () => {
        search.mockRejectedValueOnce({ message: '<b>down</b>' });
        await type('boat');
        expect($('.library-notice span').text()).toBe('<b>down</b>');
        $('.library-notice button')[0].click();
        await settle();
        expect(names()).toEqual(['boat.jpg', 'deep.jpg']);
    });
});

describe('the Files tab as the page starts it', () => {
    const start = async (switches) => {
        showPage(switches, { readdir: vi.fn(async () => [file('one.jpg'), file('two.jpg')]), search: vi.fn(), searchCounts: vi.fn() });
        window.dashboard_initial_file_path = FOLDER;
        await TabFiles.init($('.window'));
        await vi.waitFor(() => expect($('.files .row.item')).toHaveLength(2));
        const rows = $('.files .row.item').addClass('selected').get();
        const menus = [await TabFiles.generateMultiSelectContextMenu(rows), await TabFiles.generateFolderContextMenu()];
        return {
            nodes: document.querySelectorAll('[class*="library"]').length,
            entries: menus.flat().map(({ html }) => html).filter(html => html === 'Edit details'),
        };
    };
    afterEach(() => {
        TabFiles.librarySearch = null;
    });

    it('has none of the library with everything off', async () => {
        expect(await start({ metadata: false, versions: false, publicLinks: false })).toEqual({ nodes: 0, entries: [] });
        expect(TabFiles.librarySearch).toBeNull();
        await TabFiles.refreshKeepingSelection();
        expect(puter.fs.readdir).toHaveBeenCalledTimes(2);
        expect(puter.fs.search).not.toHaveBeenCalled();
        expect(puter.fs.searchCounts).not.toHaveBeenCalled();
    });

    it('has it once that is on', async () => {
        const { nodes, entries } = await start({ metadata: true });
        expect(nodes).toBeGreaterThan(0);
        // For the selection, and for the folder.
        expect(entries).toEqual(['Edit details', 'Edit details']);
    });
});
