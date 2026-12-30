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

const shares = vi.hoisted(() => ({ modes: {} }));
vi.mock('../../../helpers/sharedAccess.js', () => {
    const modeOf = path => Object.entries(shares.modes).find(([root]) => path === root || path.startsWith(`${root}/`))?.[1] ?? null;
    return {
        shared_mode_for: async path => modeOf(path),
        shared_root_for: path => (modeOf(path) ? { mode: modeOf(path) } : null),
        can_share: async path => path.startsWith('/alice') || modeOf(path) === 'manage',
    };
});
vi.mock('../UIItemPropertiesModal.js', () => ({ default: vi.fn() }));
vi.mock('./UIBulkEditModal.js', () => ({ default: vi.fn() }));
vi.mock('./replaceFile.js', () => ({ replaceFile: vi.fn() }));

globalThis.$ = jQuery;
globalThis.i18n = key => key;
window.html_encode = value => value;

const { default: UIItemPropertiesModal } = await import('../UIItemPropertiesModal.js');
const { default: UIBulkEditModal } = await import('./UIBulkEditModal.js');
const { replaceFile } = await import('./replaceFile.js');
const { addFolderItems, addLibraryItems, addSelectionItems, updateSelectionBar } = await import('./libraryMenu.js');

const row = (path, isDir = false) => {
    const node = document.createElement('div');
    for ( const [name, value] of Object.entries({ path, uid: `u-${path}`, name: path.split('/').pop(), is_dir: isDir ? '1' : '0' }) ) node.setAttribute(`data-${name}`, value);
    return node;
};
const labels = items => items.map(item => item.html ?? item);
const tab = { $el_window: $('<div><div class="files-selection-actions"><button class="share-btn"></button></div></div>') };
const menuFor = async (el) => {
    const items = [{ html: 'download' }, '-', { html: 'properties' }];
    await addLibraryItems(items, { tab, row: el, fsentry: {} });
    return labels(items);
};

beforeEach(() => {
    window.gui_params = { file_library: { metadata: true } };
    window.user = { username: 'alice' };
    window.trash_path = '/alice/Trash';
    shares.modes = { '/bob/read': 'read', '/bob/write': 'write', '/bob/manage': 'manage' };
    vi.clearAllMocks();
    tab.librarySearch = null;
    vi.stubGlobal('puter', { fs: { listVersions: vi.fn(async () => ({ items: [] })) } });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('library actions in the menus', () => {
    it('go by what you may do with the item', async () => {
        expect(await menuFor(row('/alice/a.jpg'))).toEqual(['download', 'library_edit_details', '-', 'properties']);
        expect(await menuFor(row('/alice/Photos', true))).toEqual(['download', 'library_edit_details', '-', 'properties']);
        expect(await menuFor(row('/bob/read/a.jpg'))).toEqual(['download', '-', 'properties']);
        expect(await menuFor(row('/bob/write/a.jpg'))).toContain('library_edit_details');
        expect(await menuFor(row('/bob/write/sub', true))).toContain('library_edit_details');
        expect(await menuFor(row('/bob/read/sub', true))).not.toContain('library_edit_details');
    });

    it('offer Replace with versions on, to those who can change the file', async () => {
        window.gui_params = { file_library: { versions: true } };
        expect(await menuFor(row('/alice/a.jpg'))).toEqual(['download', 'library_replace_ellipsis', '-', 'properties']);
        expect(await menuFor(row('/bob/read/a.jpg'))).toEqual(['download', '-', 'properties']);
        expect(await menuFor(row('/alice/Photos', true))).toEqual(['download', '-', 'properties']);
    });

    it('disable Replace, saying why, where versions aren’t kept', async () => {
        window.gui_params = { file_library: { versions: true } };
        puter.fs.listVersions.mockRejectedValue({ code: 'versions_unavailable' });
        const items = [];
        await addLibraryItems(items, { tab, row: row('/alice/unkept.jpg'), fsentry: {} });
        expect(items[0].disabled).toBe(true);
        expect(items[0].html).toContain('library_replace_ellipsis');
        expect(items[0].html).toContain('library_no_versions_kept');
        items[0].onClick();
        expect(replaceFile).not.toHaveBeenCalled();
    });

    it('don’t keep the menu waiting for that', async () => {
        vi.useFakeTimers();
        window.gui_params = { file_library: { versions: true } };
        puter.fs.listVersions.mockReturnValue(new Promise(() => {}));
        const items = [];
        const added = addLibraryItems(items, { tab, row: row('/alice/slow.jpg'), fsentry: {} });
        await vi.advanceTimersByTimeAsync(1000);
        await added;
        expect(items[0].disabled).toBe(false);
        items[0].onClick();
        expect(replaceFile).toHaveBeenCalledTimes(1);
    });

    it('are gone when the library is off', async () => {
        window.gui_params = { file_library: { metadata: false, versions: false, publicLinks: false } };
        expect(await menuFor(row('/alice/a.jpg'))).toEqual(['download', '-', 'properties']);
        expect(await menuFor(row('/alice/Photos', true))).toEqual(['download', '-', 'properties']);
        const items = [];
        addFolderItems(items, { tab, path: '/alice/Photos', name: 'Photos' });
        await addSelectionItems(items, { tab, rows: [row('/alice/a.jpg'), row('/alice/b.jpg')] });
        await updateSelectionBar(tab, [row('/alice/a.jpg')]);
        expect(items).toEqual([]);
        expect(tab.$el_window.find('.library-details-btn')).toHaveLength(0);
    });

    it('open the details of the folder on screen for those who can change it', () => {
        const items = [];
        addFolderItems(items, { tab, path: '/bob/read/sub', name: 'sub' });
        addFolderItems(items, { tab, path: '/alice/Trash/u-old', name: 'old' });
        expect(items).toEqual([]);
        addFolderItems(items, { tab, path: '/alice/Photos', name: 'Photos' });
        items[0].onClick();
        expect(UIItemPropertiesModal).toHaveBeenCalledWith(expect.objectContaining({ path: '/alice/Photos', name: 'Photos', tab: 'details' }));
        addFolderItems(items, { tab, path: '/bob/write/sub', name: 'sub' });
        expect(labels(items)).toEqual(['library_edit_details', 'library_edit_details']);
    });

    it('edit a selection only when everything in it can be changed, folders too', async () => {
        const items = [{ html: 'download' }, '-'];
        await addSelectionItems(items, { tab, rows: [row('/alice/a.jpg'), row('/bob/read/sub', true)] });
        expect(labels(items)).toEqual(['download', '-']);
        await addSelectionItems(items, { tab, rows: [row('/alice/a.jpg'), row('/alice/b.jpg'), row('/alice/Photos', true)] });
        items[1].onClick();
        expect(UIBulkEditModal.mock.calls[0][0].items.map(({ path }) => path)).toEqual(['/alice/a.jpg', '/alice/b.jpg', '/alice/Photos']);
    });

    it('search again after a change among search results', async () => {
        tab.librarySearch = { active: true, refreshSoon: vi.fn() };
        const items = [];
        await addSelectionItems(items, { tab, rows: ['a', 'b'].map(name => row(`/alice/${name}`)) });
        items[0].onClick();
        const [{ items: edited, onChanged }] = UIBulkEditModal.mock.calls[0];
        expect(edited.map(({ uid }) => uid)).toEqual(['u-/alice/a', 'u-/alice/b']);
        onChanged();
        expect(tab.librarySearch.refreshSoon).toHaveBeenCalled();
    });

    it('open one file on its details from the selection bar, hidden until allowed', async () => {
        await updateSelectionBar(tab, [row('/bob/read/a.jpg')]);
        const [button] = tab.$el_window.find('.library-details-btn');
        expect(button.style.display).toBe('none');
        const older = updateSelectionBar(tab, [row('/bob/read/a.jpg')]);
        await updateSelectionBar(tab, [row('/alice/a.jpg')]);
        await older;
        expect(button.style.display).toBe('');
        const picked = row('/alice/a');
        picked.className = 'row selected';
        tab.$el_window.append($('<div class="files-tab"></div>').append(picked));
        button.click();
        expect(UIItemPropertiesModal).toHaveBeenCalledWith(expect.objectContaining({ uid: 'u-/alice/a', tab: 'details' }));
    });
});
