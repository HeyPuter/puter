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
import jQuery from '../../lib/jquery-3.6.1/jquery-3.6.1.min.js';

// The tab's window and dialog plumbing isn't what these tests exercise.
vi.mock('../UIWindow.js', () => ({ default: vi.fn() }));
vi.mock('./UIDashboardDialog.js', async (importOriginal) => ({
    ...(await importOriginal()),
    default: vi.fn(),
}));
vi.mock('../UIWindowProgress.js', () => ({ default: vi.fn() }));
vi.mock('../UIContextMenu.js', () => ({ default: vi.fn() }));
vi.mock('../../helpers/generateFileContextMenu.js', () => ({ default: vi.fn(async () => []) }));
// Loaded for its imports' side effects (i18n among them); only opening is stubbed.
vi.mock('../../helpers/openItem.js', async (importOriginal) => ({
    ...(await importOriginal()),
    default: vi.fn(),
}));
vi.mock('../../helpers/itemIcon.js', async (importOriginal) => {
    const actual = await importOriginal();
    return { default: vi.fn(actual.default) };
});

globalThis.$ = jQuery;
globalThis.jQuery = jQuery;
globalThis.def = globalThis.def ?? (value => value);
globalThis.use = globalThis.use ?? (() => class {});
globalThis.html_encode = value => jQuery('<div>').text(value).html();
globalThis.i18n = globalThis.i18n ?? (key => key);
window.icons = {};

const { default: TabFiles, failedUploadsMessage, rebasePath, typeSelectTarget } = await import('./TabFiles.js');
const { default: generateFileContextMenu } = await import('../../helpers/generateFileContextMenu.js');
const { default: open_item } = await import('../../helpers/openItem.js');
const { default: itemIcon } = await import('../../helpers/itemIcon.js');

const TRASH = '/alice/Trash';

/** A Files tab listing `rows` in `currentPath`, with its footer. */
const mountListing = (rows, currentPath = TRASH) => {
    document.body.innerHTML = `
        <div class="window">
            <div class="files-tab">
                <div class="files">${rows.map(name => `<div class="row item" data-path="${currentPath}/${name}" data-size="10"></div>`).join('')}</div>
                <div class="files-footer">
                    <span class="files-footer-item-count"></span>
                    <span class="files-footer-separator"></span>
                    <span class="files-footer-selected-items"></span>
                </div>
                <div class="files-selection-actions"></div>
            </div>
        </div>`;
    TabFiles.$el_window = $('.window');
    TabFiles.currentPath = currentPath;
    TabFiles.updateFooterStats();
};

const footer = () => $('.files-footer-item-count').text();

describe('TabFiles emptying the Trash', () => {
    beforeEach(() => {
        window.trash_path = TRASH;
        window.byte_format = bytes => `${bytes} B`;
    });

    it('shows the empty notice and a zero count once the Trash is emptied here', async () => {
        mountListing(['a.txt', 'b.txt']);
        expect(footer()).toContain('2 items');
        // What a confirmed empty_trash does to the listing.
        window.empty_trash = vi.fn(async () => {
            $('.item').remove();
        });

        await TabFiles.emptyTrash();

        expect(window.empty_trash).toHaveBeenCalledTimes(1);
        expect($('.files-empty-notice').length).toBe(1);
        expect(footer()).toContain('0 items');
    });

    it('asks in the dashboard\'s own dialog and empties only on confirm', async () => {
        mountListing(['a.txt']);
        const { default: UIDashboardDialog } = await import('./UIDashboardDialog.js');
        const answers = [];
        window.empty_trash = vi.fn(async ({ confirm }) => {
            answers.push(await confirm());
        });

        UIDashboardDialog.mockClear();
        UIDashboardDialog.mockResolvedValueOnce(false);
        await TabFiles.emptyTrash();
        UIDashboardDialog.mockResolvedValueOnce(true);
        await TabFiles.emptyTrash();

        expect(UIDashboardDialog).toHaveBeenCalledWith(expect.objectContaining({
            tone: 'danger',
            $container: TabFiles.$el_window,
        }));
        expect(UIDashboardDialog.mock.calls[0][0].message).toMatch(/permanently delete the items in Trash/);
        expect(answers).toEqual([false, true]);
    });

    it('leaves a Trash the user chose not to empty as it was', async () => {
        mountListing(['a.txt']);
        window.empty_trash = vi.fn(async () => {});

        await TabFiles.emptyTrash();

        expect($('.item').length).toBe(1);
        expect($('.files-empty-notice').length).toBe(0);
        expect(footer()).toContain('1 item');
    });

    it('touches nothing when the listing is not the Trash', () => {
        mountListing([], '/alice/Documents');
        $('.files-footer-item-count').text('stale');

        TabFiles.syncEmptiedTrash();

        expect($('.files-empty-notice').length).toBe(0);
        expect(footer()).toBe('stale');
    });
});

describe('TabFiles restoring from the Trash', () => {
    beforeEach(() => {
        window.trash_path = TRASH;
        window.byte_format = bytes => `${bytes} B`;
        window.refresh_trash_state = vi.fn(async () => {});
        window.puter = { fs: { move: vi.fn(async () => ({})) } };
    });

    afterEach(() => vi.restoreAllMocks());

    it('says in the user\'s language when an item has no record of where it came from', async () => {
        const { default: UIDashboardDialog } = await import('./UIDashboardDialog.js');
        UIDashboardDialog.mockClear();
        mountListing(['uid-1']);
        const row = $('.files .row')[0];
        row.setAttribute('data-name', 'notes.txt');
        row.setAttribute('data-uid', 'uid-1');

        vi.spyOn(console, 'error').mockImplementation(() => {});
        await TabFiles.restoreRows([row]);

        expect(puter.fs.move).not.toHaveBeenCalled();
        expect(UIDashboardDialog).toHaveBeenCalledWith(expect.objectContaining({
            message: '“notes.txt” can’t be restored because where it was deleted from isn’t known.',
        }));
        expect($('.files .row')).toHaveLength(1);
    });
});

describe('TabFiles New menu creates', () => {
    const menuItem = (pattern, folder) => TabFiles.generateFolderContextMenu(folder)
        .find(item => item && item.items).items.find(item => item && pattern.test(item.html));
    let uploads;

    beforeEach(() => {
        mountListing([], '/alice/Documents');
        window.user = { username: 'alice' };
        window.trash_path = TRASH;
        window.shared_path = '/alice/Shared';
        window.file_templates = [];
        window.sites = [];
        window.actions_history = [];
        window.activate_item_name_editor = vi.fn();
        vi.spyOn(TabFiles, 'pushNavHistory').mockImplementation(() => {});
        uploads = [];
        window.puter = { fs: { upload: vi.fn((file, dirname) => new Promise(resolve => {
            uploads.push(() => resolve({ uid: `u${uploads.length}`, name: file.name, path: `${dirname}/${file.name}` }));
        })) } };
        vi.spyOn(TabFiles, 'acceptsNewItemsHere').mockReturnValue(true);
        vi.spyOn(TabFiles, 'acceptsNewItems').mockReturnValue(true);
        vi.spyOn(TabFiles, 'renderItem').mockResolvedValue();
        TabFiles.loadingFolder = false;
        TabFiles._creatingItem = 0;
        TabFiles.trashedNames ??= new Map();
        TabFiles.deferredAdds ??= [];
    });

    afterEach(() => vi.restoreAllMocks());

    it('puts the real create_file back when two overlap, whichever finishes first', async () => {
        const real = vi.fn();
        window.create_file = real;

        const first = menuItem(/text_document|Text/).onClick();
        const second = menuItem(/html_document|HTML/).onClick();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(uploads).toHaveLength(2);
        uploads[0]();
        await first;
        uploads[1]();
        await second;

        expect(window.create_file).toBe(real);
        expect(TabFiles._creatingItem).toBe(0);

        const third = menuItem(/text_document|Text/).onClick();
        const fourth = menuItem(/html_document|HTML/).onClick();
        await new Promise(resolve => setTimeout(resolve, 0));
        uploads[3]();
        await fourth;
        uploads[2]();
        await third;

        expect(window.create_file).toBe(real);
        expect(TabFiles._creatingItem).toBe(0);
    });

    it('leaves a listing the user moved to alone when the upload lands after', async () => {
        window.create_file = vi.fn();
        vi.spyOn(TabFiles, 'renderDirectory').mockResolvedValue();
        const created = menuItem(/text_document|Text/).onClick();
        await new Promise(resolve => setTimeout(resolve, 0));

        // The user opened Pictures; its listing is still loading.
        TabFiles.loadingFolder = true;
        uploads[0]();
        await created;
        expect(TabFiles.renderItem).not.toHaveBeenCalled();
        expect(TabFiles.renderDirectory).not.toHaveBeenCalled();
        expect(window.activate_item_name_editor).not.toHaveBeenCalled();
    });

    it('does not pull the user back once they are in another folder', async () => {
        window.create_file = vi.fn();
        vi.spyOn(TabFiles, 'renderDirectory').mockResolvedValue();
        const created = menuItem(/text_document|Text/).onClick();
        await new Promise(resolve => setTimeout(resolve, 0));

        TabFiles.currentPath = '/alice/Pictures';
        uploads[0]();
        await created;
        expect(TabFiles.renderDirectory).not.toHaveBeenCalled();
        expect(TabFiles.renderItem).not.toHaveBeenCalled();
    });

    it('still goes to the folder whose menu made the file', async () => {
        window.create_file = vi.fn();
        vi.spyOn(TabFiles, 'renderDirectory').mockResolvedValue();
        const created = menuItem(/text_document|Text/, '/alice/Videos').onClick();
        await new Promise(resolve => setTimeout(resolve, 0));

        uploads[0]();
        await created;
        expect(TabFiles.renderDirectory).toHaveBeenCalledWith('/alice/Videos', { consistency: 'strong' });
    });
});

describe('failedUploadsMessage', () => {
    it('puts each failed item on its own line', () => {
        const message = failedUploadsMessage({ failedItems: [
            { path: '/alice/a.txt', message: 'Too large' },
            { name: 'b.txt' },
            { requestIndex: 3 },
        ] });
        // A "\n" would collapse into a space in the dialog's HTML.
        expect(message.split('<br>').slice(1)).toEqual([
            '- /alice/a.txt (Too large)',
            '- b.txt',
            '- item 3',
        ]);
        expect(message).not.toContain('\n');
    });

    it('has nothing to say when no item is named', () => {
        expect(failedUploadsMessage({ message: 'offline' })).toBeNull();
        expect(failedUploadsMessage(undefined)).toBeNull();
    });
});

describe('TabFiles.moveDraggedRows', () => {
    const rowAt = (rowPath) => $(`<div class="row item" data-path="${rowPath}"></div>`)[0];

    beforeEach(() => {
        window.user = { username: 'alice' };
        window.move_items = vi.fn(async () => {});
    });

    it('leaves out rows dropped back into the folder they are in', async () => {
        const stays = rowAt('/alice/Documents/a.txt');
        const moves = rowAt('/alice/Pictures/b.png');

        await TabFiles.moveDraggedRows([stays, moves], '/alice/Documents');

        expect(window.move_items).toHaveBeenCalledWith([moves], '/alice/Documents');
    });

    it('leaves out the target folder and any folder holding it', async () => {
        const target = rowAt('/alice/Documents/Work');
        const ancestor = rowAt('/alice/Documents');
        const moves = rowAt('/alice/Pictures/b.png');

        await TabFiles.moveDraggedRows([target, ancestor, moves], '/alice/Documents/Work');

        expect(window.move_items).toHaveBeenCalledWith([moves], '/alice/Documents/Work');
    });

    it('moves nothing when every row is already there', async () => {
        await TabFiles.moveDraggedRows([rowAt('/alice/Documents/a.txt'), rowAt('/alice/Documents/b.txt')], '/alice/Documents');

        expect(window.move_items).not.toHaveBeenCalled();
    });
});

describe('TabFiles.dropRowsInto', () => {
    const rowAt = (rowPath) => $(`<div class="row item" data-path="${rowPath}" data-uid="u-${rowPath}"></div>`)[0];

    beforeEach(() => {
        window.user = { username: 'alice' };
        window.trash_path = TRASH;
        window.feature_flags = { create_shortcut: true };
        window.move_items = vi.fn(async () => {});
        window.copy_items = vi.fn(async () => {});
        window.create_shortcut = vi.fn(async () => {});
    });

    it('copies on Ctrl, makes shortcuts on Alt, moves otherwise', async () => {
        const row = rowAt('/alice/Documents/a.txt');

        await TabFiles.dropRowsInto([row], '/alice/Pictures', { ctrlKey: true });
        expect(window.copy_items).toHaveBeenCalledWith([row], '/alice/Pictures');

        await TabFiles.dropRowsInto([row], '/alice/Pictures', { altKey: true });
        expect(window.create_shortcut).toHaveBeenCalledWith('a.txt', false, '/alice/Pictures', null, 'u-/alice/Documents/a.txt', '/alice/Documents/a.txt');

        await TabFiles.dropRowsInto([row], '/alice/Pictures', {});
        expect(window.move_items).toHaveBeenCalledWith([row], '/alice/Pictures');
    });

    it('trashes what is dropped on the Trash whatever the modifier', async () => {
        const row = rowAt('/alice/Documents/a.txt');

        await TabFiles.dropRowsInto([row], TRASH, { ctrlKey: true });
        await TabFiles.dropRowsInto([row], TRASH, { altKey: true });

        expect(window.copy_items).not.toHaveBeenCalled();
        expect(window.create_shortcut).not.toHaveBeenCalled();
        expect(window.move_items).toHaveBeenCalledTimes(2);
        expect(window.move_items).toHaveBeenCalledWith([row], TRASH);
    });
});

describe('rebasePath', () => {
    it('moves the folder itself and anything under it', () => {
        expect(rebasePath('/alice/Proj', '/alice/Proj', '/alice/Proj2')).toBe('/alice/Proj2');
        expect(rebasePath('/alice/Proj/src/a', '/alice/Proj', '/alice/Proj2')).toBe('/alice/Proj2/src/a');
    });

    it('leaves siblings that only share a prefix, and non-strings, alone', () => {
        expect(rebasePath('/alice/Projects', '/alice/Proj', '/alice/Proj2')).toBe('/alice/Projects');
        expect(rebasePath(null, '/alice/Proj', '/alice/Proj2')).toBe(null);
    });
});

describe('TabFiles.rebaseNavHistory', () => {
    it('points Back/Forward entries at a renamed folder', () => {
        window.dashboard_nav_history = ['/alice', '/alice/Proj', '/alice/Proj/src', '/alice/Projects'];

        TabFiles.rebaseNavHistory('/alice/Proj', '/alice/Proj2');

        expect(window.dashboard_nav_history).toEqual(['/alice', '/alice/Proj2', '/alice/Proj2/src', '/alice/Projects']);
    });
});

describe('TabFiles opening a folder that fails to list', () => {
    beforeEach(() => {
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        window.trash_path = TRASH;
        window.byte_format = bytes => `${bytes} B`;
        window.puter = { fs: { readdir: vi.fn(async () => {
            throw new Error('not found');
        }) } };
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('moves to that folder and creates nothing in it', async () => {
        mountListing([], '/alice/Documents');
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();

        await TabFiles.renderDirectory('/alice/Gone');

        expect(TabFiles.currentPath).toBe('/alice/Gone');
        expect($('.files').text()).toContain("couldn't be opened");
        expect(TabFiles.acceptsNewItems('/alice/Gone')).toBe(false);
        expect(TabFiles.acceptsNewItems('/alice/Documents')).toBe(true);
        expect(TabFiles.renderingDirectory).toBe(false);
    });

    it('keeps the rows when a refresh of it can\'t reach the server', async () => {
        mountListing(['a.txt'], '/alice/Documents');
        TabFiles.renderingDirectory = false;
        // puter.js rejects with the XMLHttpRequest itself, which has no code.
        window.puter.fs.readdir = vi.fn(async () => {
            throw { status: 0 };
        });

        await TabFiles.renderDirectory('/alice/Documents');

        expect($('.files .row')).toHaveLength(1);
        expect(TabFiles.acceptsNewItems('/alice/Documents')).toBe(true);
        expect(TabFiles.renderingDirectory).toBe(false);
    });

    it('says so when a refresh finds it gone', async () => {
        mountListing(['a.txt'], '/alice/Documents');
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();
        window.puter.fs.readdir = vi.fn(async () => {
            throw { code: 'subject_does_not_exist', message: 'Subject does not exist' };
        });

        await TabFiles.renderDirectory('/alice/Documents');

        expect($('.files .row')).toHaveLength(0);
        expect($('.files').text()).toContain("couldn't be opened");
    });
});

describe('TabFiles beside a file picker', () => {
    beforeEach(() => {
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        window.trash_path = TRASH;
        window.shared_path = 'puter://shared';
        window.puter = { fs: { readdir: vi.fn(async () => []) } };
        window.dashboard_nav_history = ['/alice/Documents'];
        window.dashboard_nav_history_current_position = 0;
        $.fn.droppable ??= function () {
            return this;
        };
    });

    it('leaves the picker\'s crumbs and selection alone, though they share its markup', async () => {
        mountListing(['a.txt'], '/alice/Documents');
        $('.window').first().find('.files-tab').prepend('<div class="path-breadcrumbs"></div>');
        $('body').append(`
            <div class="window window-filedialog">
                <div class="files-tab">
                    <div class="path-breadcrumbs">picker crumbs</div>
                    <div class="files"><div class="row item selected" data-uid="p1"></div></div>
                </div>
            </div>`);
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();

        await TabFiles.renderDirectory('/alice/Pictures');

        expect($('.window-filedialog .path-breadcrumbs').text()).toBe('picker crumbs');
        expect($('.window-filedialog .row').hasClass('selected')).toBe(true);
        expect($('.window').first().find('.path-breadcrumbs .dirname').last().text()).toBe('Pictures');
    });

    it('leaves the keyboard on the picker\'s crumb when the Files tab lists its folder again', async () => {
        mountListing(['a.txt'], '/alice/Documents');
        $('.window').first().find('.files-tab').prepend('<div class="path-breadcrumbs"></div>');
        $('body').append(`
            <div class="window window-filedialog">
                <div class="files-tab">
                    <div class="path-breadcrumbs"><span class="dirname" tabindex="0" data-path="/alice/Desktop">Desktop</span></div>
                </div>
            </div>`);
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();
        const pickerCrumb = $('.window-filedialog .dirname')[0];
        pickerCrumb.focus();
        expect(pickerCrumb.matches(':focus-visible')).toBe(true);

        await TabFiles.renderDirectory('/alice/Pictures');

        expect(document.activeElement).toBe(pickerCrumb);
    });
});

describe('TabFiles opening a folder during a refresh', () => {
    beforeEach(() => {
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        window.trash_path = TRASH;
        window.byte_format = bytes => `${bytes} B`;
    });

    it('opens it, and the refresh gives way', async () => {
        mountListing([], '/alice/Documents');
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();
        let finishRefresh;
        window.puter = { fs: { readdir: vi.fn(({ path }) => (path === '/alice/Documents'
            ? new Promise(resolve => {
                finishRefresh = resolve;
            })
            : Promise.resolve([]))) } };

        const refresh = TabFiles.renderDirectory('/alice/Documents');
        await TabFiles.renderDirectory('/alice/Pictures');
        expect(TabFiles.currentPath).toBe('/alice/Pictures');

        finishRefresh([]);
        await refresh;
        expect(TabFiles.currentPath).toBe('/alice/Pictures');
        expect(TabFiles.renderingDirectory).toBe(false);
    });
});

describe('TabFiles New Folder', () => {
    beforeEach(() => {
        window.user = { username: 'alice', directories: {} };
        window.trash_path = TRASH;
        window.byte_format = bytes => `${bytes} B`;
        window.global_element_id = 1;
        window.activate_item_name_editor = vi.fn();
        window.actions_history = [{ operation: 'upload', data: ['/alice/Documents/notes.txt'] }];
        window.puter = { fs: { mkdir: vi.fn(async () => ({
            uid: 'f1', name: 'New Folder', path: '/alice/Documents/New Folder', is_dir: true,
        })) } };
        vi.spyOn(TabFiles, 'renderItem').mockImplementation(async (file) => {
            $('.files').append(`<div class="row item" data-uid="${file.uid}" data-path="${file.path}"></div>`);
        });
        vi.spyOn(TabFiles, 'insertAtSortedPosition').mockImplementation(() => {});
        vi.spyOn(TabFiles, 'applyColumnWidths').mockImplementation(() => {});
        TabFiles.deferredAdds = [];
    });

    it('is what Undo takes back, not the upload before it', async () => {
        mountListing([], '/alice/Documents');
        TabFiles.renderingDirectory = false;
        TabFiles._creatingItem = 0;

        await TabFiles.createFolderInstant('/alice/Documents');

        const last = window.actions_history.at(-1);
        expect(last.operation).toBe('create_folder');
        expect($(last.data).attr('data-path')).toBe('/alice/Documents/New Folder');
    });

    it('becomes the selection the footer counts', async () => {
        mountListing(['a.txt', 'b.txt'], '/alice/Documents');
        $('.files .row').addClass('selected');
        TabFiles.updateFooterStats();
        TabFiles.renderingDirectory = false;
        TabFiles._creatingItem = 0;

        await TabFiles.createFolderInstant('/alice/Documents');

        expect($('.files .row.selected')).toHaveLength(1);
        expect($('.files-footer-selected-items').text()).toMatch(/^1 item selected/);
    });

    it('lets items added meanwhile in, once it is made', async () => {
        mountListing([], '/alice/Documents');
        TabFiles.renderingDirectory = false;
        TabFiles._creatingItem = 0;
        let finishMkdir;
        window.puter.fs.mkdir = vi.fn(() => new Promise((resolve) => {
            finishMkdir = resolve;
        }));
        const added = vi.fn();
        const previous = window.UIDashboardFileItem;
        window.UIDashboardFileItem = (file) => {
            if ( TabFiles._creatingItem ) TabFiles.deferredAdds.push(file);
            else added(file);
        };

        const creating = TabFiles.createFolderInstant('/alice/Documents');
        await vi.waitFor(() => expect(finishMkdir).toBeTypeOf('function'));
        window.UIDashboardFileItem({ uid: 'u2', path: '/alice/Documents/from-elsewhere.txt' });
        expect(added).not.toHaveBeenCalled();
        finishMkdir({ uid: 'f1', name: 'New Folder', path: '/alice/Documents/New Folder', is_dir: true });
        await creating;

        expect(added).toHaveBeenCalledWith({ uid: 'u2', path: '/alice/Documents/from-elsewhere.txt' });
        window.UIDashboardFileItem = previous;
    });

    it('says so when the network fails, rather than vanishing', async () => {
        const { default: UIDashboardDialog } = await import('./UIDashboardDialog.js');
        UIDashboardDialog.mockClear();
        mountListing([], '/alice/Documents');
        TabFiles.renderingDirectory = false;
        TabFiles._creatingItem = 0;
        // puter.js rejects with the XMLHttpRequest itself, which has no message.
        window.puter.fs.mkdir = vi.fn(async () => {
            throw { status: 0 };
        });

        await TabFiles.createFolderInstant('/alice/Documents');

        expect($('.files .row')).toHaveLength(0);
        expect(UIDashboardDialog).toHaveBeenCalledWith(expect.objectContaining({ message: 'An unknown error occurred.' }));
    });

    it('is made, not dropped, while the folder is refreshing', async () => {
        mountListing([], '/alice/Documents');
        TabFiles.trashedNames ??= new Map();
        TabFiles._creatingItem = 0;
        window.home_path = '/alice';
        window.puter.fs.readdir = vi.fn(async () => []);
        TabFiles.renderingDirectory = true;
        TabFiles.refreshInFlight = true;

        await TabFiles.createFolderInstant('/alice/Documents');

        expect(window.puter.fs.mkdir).toHaveBeenCalled();
        expect(TabFiles.renderingDirectory).toBe(false);
    });
});

describe('TabFiles.moveClipboardItems', () => {
    beforeEach(() => {
        window.user = { username: 'alice' };
        window.actions_history = [{ operation: 'upload', data: ['/alice/Documents/notes.txt'] }];
        window.clipboard = [{ path: '/alice/Documents/a.txt', uid: 'a1' }];
        window.puter = { fs: { move: vi.fn(async () => ({
            moved: { uid: 'a1', name: 'a.txt', path: '/alice/Pictures/a.txt', is_dir: false },
        })) } };
    });

    it('is what Undo takes back, not the upload before it', async () => {
        await TabFiles.moveClipboardItems('/alice/Pictures');

        const last = window.actions_history.at(-1);
        expect(last.operation).toBe('move');
        expect(last.data).toEqual([expect.objectContaining({
            original_path: '/alice/Documents/a.txt',
            options: expect.objectContaining({ uid: 'a1', path: '/alice/Pictures/a.txt' }),
        })]);
    });

    it("is what Undo takes back after a row menu's Cut too", async () => {
        window.clipboard = ['/alice/Documents/a.txt'];
        await TabFiles.moveClipboardItems('/alice/Pictures');

        expect(window.puter.fs.move).toHaveBeenCalledWith(expect.objectContaining({ source: '/alice/Documents/a.txt' }));
        const last = window.actions_history.at(-1);
        expect(last.operation).toBe('move');
        expect(last.data).toEqual([expect.objectContaining({ original_path: '/alice/Documents/a.txt' })]);
    });
});

describe('TabFiles refreshing a folder during a refresh of it', () => {
    beforeEach(() => {
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        window.trash_path = TRASH;
        window.byte_format = bytes => `${bytes} B`;
        vi.spyOn(TabFiles, 'renderItem').mockImplementation(async (file) => {
            $('.files').append(`<div class="row item" data-uid="${file.uid}" data-path="${file.path}" data-name="${file.name}"></div>`);
        });
    });

    it("shows the later listing, not the earlier one's", async () => {
        mountListing([], '/alice/Documents');
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();
        const entry = name => ({ uid: name, name, path: `/alice/Documents/${name}`, is_dir: false, size: 1, modified: 0 });
        let finishFirst;
        window.puter = { fs: { readdir: vi.fn()
            .mockImplementationOnce(() => new Promise(resolve => {
                finishFirst = resolve;
            }))
            .mockImplementationOnce(async () => [entry('a.txt'), entry('b.txt')]) } };

        const first = TabFiles.renderDirectory('/alice/Documents', { consistency: 'strong' });
        await TabFiles.renderDirectory('/alice/Documents', { consistency: 'strong' });
        finishFirst([entry('a.txt')]);
        await first;

        expect($('.files .row').map((_, r) => r.getAttribute('data-name')).get().sort()).toEqual(['a.txt', 'b.txt']);
        expect(TabFiles.renderingDirectory).toBe(false);
    });
});

describe('TabFiles drawing a file whose new thumbnail is still being made', () => {
    const OLD = 'https://thumbnails.example/old';
    const photo = (overrides = {}) => ({
        uid: 'photo', name: 'photo.png', path: '/alice/Pictures/photo.png', type: 'image/png',
        is_dir: false, size: 4, modified: 1, thumbnail: OLD, ...overrides,
    });
    const img = () => $('.files .item .item-icon > img')[0];
    let observe;

    beforeEach(async () => {
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        window.trash_path = TRASH;
        window.appdata_path = '/alice/AppData';
        window.shared_path = 'puter://shared';
        window.icons = { 'file.svg': 'file.svg', 'file-image.svg': 'file-image.svg' };
        window.byte_format = bytes => `${bytes} B`;
        window.determine_website_url = () => null;
        // Stubbed by the tests above.
        vi.mocked(TabFiles.renderItem).mockRestore?.();
        vi.spyOn(TabFiles, 'createItemListeners').mockImplementation(() => {});
        mountListing([], '/alice/Pictures');
        TabFiles.renderingDirectory = false;
        TabFiles.currentView = 'grid';
        TabFiles.trashedNames ??= new Map();
        observe = vi.fn((_row, _fsentry, _place, options) => !! options?.showsOld);
        TabFiles.missingThumbnails = { observe, reset: vi.fn() };
        await TabFiles.renderItem(photo());
    });

    afterEach(() => {
        vi.mocked(TabFiles.createItemListeners).mockRestore();
        TabFiles.missingThumbnails = undefined;
        TabFiles.currentView = 'list';
        window.icons = {};
    });

    const refreshWith = (entry) => {
        window.puter = { fs: { readdir: vi.fn(async () => [entry]) } };
        return TabFiles.renderDirectory('/alice/Pictures');
    };

    it('keeps the old one on screen through refreshes of the folder', async () => {
        const shown = img();
        await refreshWith(photo({ modified: 2, thumbnail: null }));
        expect(img()).toBe(shown);
        await refreshWith(photo({ modified: 2, thumbnail: null }));
        expect(img()).toBe(shown);
        expect($('.files .item .item-icon > img')).toHaveLength(1);
    });

    it('shows the type icon when no new one is coming', async () => {
        observe.mockReturnValue(false);
        await refreshWith(photo({ modified: 2, thumbnail: null }));
        expect(img().classList.contains('row-thumb')).toBe(false);
    });

    it('shows the new one when the listing has it', async () => {
        observe.mockReturnValue(false);
        await refreshWith(photo({ modified: 2, thumbnail: 'https://thumbnails.example/new' }));
        expect(img().getAttribute('src')).toBe('https://thumbnails.example/new');
    });

    it('keeps one stored while the listing was being fetched', async () => {
        observe.mockReturnValue(false);
        await refreshWith(photo({ thumbnail: null }));
        expect(img().getAttribute('src')).toBe(OLD);
    });

    it('keeps the old one when the file is renamed', async () => {
        const $row = $('.files .item');
        const fsentry = Object.assign($row.data('fsentry'), { name: 'b.png', path: '/alice/Pictures/b.png', thumbnail: null });
        observe.mockReturnValue(true);
        TabFiles.followRename($row, fsentry, '/alice/Pictures/photo.png');
        await new Promise(resolve => setTimeout(resolve));
        expect(img().getAttribute('src')).toBe(OLD);
    });
});

describe('TabFiles.toggleSelectMode', () => {
    beforeEach(() => {
        window.trash_path = TRASH;
        window.byte_format = bytes => `${bytes} B`;
    });

    it('shows the action bar for rows selected before it was entered', () => {
        mountListing(['a.txt', 'b.txt'], '/alice/Documents');
        $('.files .row').first().addClass('selected');
        TabFiles.selectModeActive = false;

        TabFiles.toggleSelectMode();

        expect($('.files-selection-actions').hasClass('visible')).toBe(true);
        TabFiles.toggleSelectMode();
        expect($('.files-selection-actions').hasClass('visible')).toBe(false);
    });
});

describe('TabFiles footer', () => {
    it('gives sizes as the rows do', () => {
        window.trash_path = TRASH;
        mountListing(['a.txt'], '/alice/Documents');
        $('.files .row').attr('data-size', '1536').addClass('selected');
        TabFiles.updateFooterStats();
        expect($('.files-footer-item-count').text()).toContain('1.5 KB');
        expect($('.files-footer-selected-items').text()).toContain('1.5 KB');

        $('.files .row').attr('data-size', '0');
        TabFiles.updateFooterStats();
        expect($('.files-footer-item-count').text()).toContain('0 B');
    });
});

describe('typeSelectTarget', () => {
    const names = ['notes', 'readme', 'report-a', 'report-b', 'zip'];

    it('steps through the names a repeated letter starts', () => {
        expect(typeSelectTarget(names, -1, 'r')).toBe(1);
        expect(typeSelectTarget(names, 1, 'r')).toBe(2);
        expect(typeSelectTarget(names, 2, 'rr')).toBe(3);
        expect(typeSelectTarget(names, 3, 'rrr')).toBe(1);
        expect(typeSelectTarget(names, 0, 'r')).toBe(1);
    });

    it('keeps a selected row a longer prefix still matches', () => {
        expect(typeSelectTarget(names, 3, 're')).toBe(3);
        expect(typeSelectTarget(names, 1, 'rep')).toBe(2);
        expect(typeSelectTarget(names, 0, 'rep')).toBe(2);
    });

    it('finds nothing to select for a prefix nothing has', () => {
        expect(typeSelectTarget(names, 0, 'q')).toBe(-1);
    });
});

describe('TabFiles.updateNavButtonStates', () => {
    it('takes a disabled arrow out of the Tab order and puts it back', () => {
        document.body.innerHTML = `
            <div class="window">
                <img class="path-btn path-btn-back" tabindex="0">
                <img class="path-btn path-btn-forward" tabindex="0">
                <img class="path-btn path-btn-up" tabindex="0">
            </div>`;
        TabFiles.$el_window = $('.window');
        TabFiles.currentPath = '/alice/Documents';
        window.dashboard_nav_history = ['/alice', '/alice/Documents'];
        window.dashboard_nav_history_current_position = 1;

        TabFiles.updateNavButtonStates();

        expect($('.path-btn-back').attr('tabindex')).toBe('0');
        expect($('.path-btn-forward').attr('tabindex')).toBe('-1');
        expect($('.path-btn-forward').attr('aria-disabled')).toBe('true');
    });

    it('moves the focus off an arrow it disables', () => {
        document.body.innerHTML = `
            <div class="window">
                <img class="path-btn path-btn-back" tabindex="0">
                <img class="path-btn path-btn-forward" tabindex="0">
                <img class="path-btn path-btn-up" tabindex="0">
            </div>`;
        TabFiles.$el_window = $('.window');
        TabFiles.currentPath = '/alice';
        window.dashboard_nav_history = ['/alice', '/alice/Documents'];
        // Back was pressed from Documents.
        window.dashboard_nav_history_current_position = 0;
        $('.path-btn-back')[0].focus();

        TabFiles.updateNavButtonStates();

        expect(document.activeElement).toBe($('.path-btn-forward')[0]);
    });
});

describe('TabFiles cancelling a drag that opened a folder', () => {
    beforeEach(() => {
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        window.trash_path = TRASH;
        window.byte_format = bytes => `${bytes} B`;
    });

    it('goes back even while that folder is still loading', async () => {
        mountListing([], '/alice/Documents');
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();
        window.puter = { fs: { readdir: vi.fn(({ path }) => (path === '/alice/Pictures'
            ? new Promise(() => {})
            : Promise.resolve([]))) } };
        window.dashboard_nav_history = ['/alice/Documents'];
        window.dashboard_nav_history_current_position = 0;

        TabFiles.springLoadedOriginalPath = '/alice/Documents';
        TabFiles.pushNavHistory('/alice/Pictures');
        void TabFiles.renderDirectory('/alice/Pictures');
        TabFiles.navigateBackFromSpringLoad();
        await vi.waitFor(() => expect(TabFiles.renderingDirectory).toBe(false));

        expect(TabFiles.currentPath).toBe('/alice/Documents');
        expect(window.dashboard_nav_history_current_position).toBe(0);
    });
});

describe('TabFiles image preview', () => {
    it('closes once the row it shows is gone', () => {
        window.trash_path = TRASH;
        mountListing(['a.png'], '/alice/Pictures');
        $('.files .row').attr('data-uid', 'u1');
        $('body').append('<div class="image-preview-popover"></div>');
        TabFiles.previewOpen = true;
        TabFiles.previewCurrentUid = 'u1';

        TabFiles.updateFooterStats();
        expect(TabFiles.previewOpen).toBe(true);

        $('.files .row').remove();
        TabFiles.updateFooterStats();
        expect(TabFiles.previewOpen).toBe(false);
        expect($('.image-preview-popover')).toHaveLength(0);
    });

    it('is not offered for a file named after an image type', async () => {
        mountListing(['png'], '/alice/Pictures');
        $('.files .row').attr({ 'data-uid': 'u1', 'data-name': 'png', 'data-is_dir': '0' });
        window.puter = { fs: { read: vi.fn(async () => new Blob(['x'])) } };
        TabFiles.previewOpen = false;

        await TabFiles.showImagePreview($('.files .row'));

        expect(window.puter.fs.read).not.toHaveBeenCalled();
        expect(TabFiles.previewOpen).toBe(false);
    });

    it('can be cancelled while its image is still loading', async () => {
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        TabFiles.trashedNames ??= new Map();
        TabFiles.renderingDirectory = false;
        mountListing(['a.png'], '/alice/Pictures');
        $('.files .row').attr({ 'data-uid': 'u1', 'data-name': 'a.png', 'data-is_dir': '0' });
        let finishUrl;
        window.puter = { fs: {
            read: vi.fn(() => new Promise(resolve => {
                finishUrl = resolve;
            })),
            readdir: vi.fn(async () => []),
        } };

        const preview = TabFiles.showImagePreview($('.files .row'));
        expect(TabFiles.previewOpen).toBe(true);
        // Opening another folder meanwhile, as a double-click on one would.
        await TabFiles.renderDirectory('/alice/Documents');
        finishUrl(new Blob(['x']));
        await preview;

        expect(TabFiles.previewOpen).toBe(false);
        expect($('.image-preview-popover')).toHaveLength(0);
    });

    it('reads the image rather than spending an access token on it, from a typed blob: URL', async () => {
        mountListing(['photo.PNG'], '/alice/Pictures');
        $('.files .row').attr({ 'data-uid': 'u1', 'data-name': 'photo.PNG', 'data-is_dir': '0' });
        window.puter = { fs: { read: vi.fn(async () => new Blob(['x'])), getReadURL: vi.fn() } };
        const created = [];
        URL.createObjectURL = vi.fn((blob) => {
            created.push(blob);
            return 'blob:preview';
        });
        URL.revokeObjectURL = vi.fn();

        await TabFiles.showImagePreview($('.files .row'));

        expect(window.puter.fs.getReadURL).not.toHaveBeenCalled();
        expect(created[0].type).toBe('image/png');
        expect($('.image-preview-popover img').attr('src')).toBe('blob:preview');

        TabFiles.closeImagePreview();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
    });

    it('shows an SVG from a data: URL, never a blob: URL on this origin', async () => {
        mountListing(['logo.SVG'], '/alice/Pictures');
        $('.files .row').attr({ 'data-uid': 'u1', 'data-name': 'logo.SVG', 'data-is_dir': '0' });
        const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
        window.puter = { fs: { read: vi.fn(async () => new Blob([svg])), getReadURL: vi.fn() } };
        URL.createObjectURL = vi.fn(() => 'blob:preview');
        URL.revokeObjectURL = vi.fn();

        await TabFiles.showImagePreview($('.files .row'));

        expect(URL.createObjectURL).not.toHaveBeenCalled();
        expect($('.image-preview-popover img').attr('src'))
            .toBe(`data:image/svg+xml;base64,${btoa(svg)}`);
        expect(TabFiles.previewOpen).toBe(true);
        TabFiles.closeImagePreview();
    });

    it('drops an SVG that a newer preview supersedes while it encodes', async () => {
        mountListing(['a.svg', 'b.png'], '/alice/Pictures');
        const $rows = $('.files .row');
        $rows.eq(0).attr({ 'data-uid': 'u1', 'data-name': 'a.svg', 'data-is_dir': '0' });
        $rows.eq(1).attr({ 'data-uid': 'u2', 'data-name': 'b.png', 'data-is_dir': '0' });
        window.puter = { fs: { read: vi.fn(async () => new Blob(['<svg/>'])) } };
        URL.createObjectURL = vi.fn(() => 'blob:b');
        URL.revokeObjectURL = vi.fn();
        const RealFileReader = globalThis.FileReader;
        let finishEncode;
        globalThis.FileReader = class {
            readAsDataURL () {
                finishEncode = () => {
                    this.result = 'data:image/svg+xml;base64,';
                    this.onload();
                };
            }
        };

        try {
            const first = TabFiles.showImagePreview($rows.eq(0));
            await vi.waitFor(() => expect(finishEncode).toBeDefined());
            await TabFiles.showImagePreview($rows.eq(1));
            finishEncode();
            await first;
        } finally {
            globalThis.FileReader = RealFileReader;
        }

        expect($('.image-preview-popover')).toHaveLength(1);
        expect($('.image-preview-popover').attr('data-uid')).toBe('u2');
        expect($('.image-preview-popover img').attr('src')).toBe('blob:b');
        TabFiles.closeImagePreview();
    });

    it('closes, rather than showing the last image, when the next one fails to load', async () => {
        mountListing(['b.png'], '/alice/Pictures');
        $('.files .row').attr({ 'data-uid': 'u2', 'data-name': 'b.png', 'data-is_dir': '0' });
        $('body').append('<div class="image-preview-popover" data-uid="u1"></div>');
        TabFiles.previewOpen = true;
        TabFiles.previewCurrentUid = 'u1';
        window.puter = { fs: { read: vi.fn(async () => { throw new Error('gone'); }) } };
        vi.spyOn(console, 'error').mockImplementation(() => {});

        await TabFiles.showImagePreview($('.files .row'));

        expect(TabFiles.previewOpen).toBe(false);
        expect($('.image-preview-popover')).toHaveLength(0);
        vi.restoreAllMocks();
    });
});

describe('TabFiles.acceptsNewItems', () => {
    it('refuses a folder shared to view only, and takes one shared to edit', async () => {
        const { remember_shared_roots } = await import('../../helpers/sharedAccess.js');
        window.user = { username: 'alice' };
        window.trash_path = TRASH;
        remember_shared_roots([
            { path: '/bob/Photos', mode: 'read' },
            { path: '/bob/Drafts', mode: 'write' },
        ]);

        expect(TabFiles.acceptsNewItems('/bob/Photos')).toBe(false);
        expect(TabFiles.acceptsNewItems('/bob/Photos/2024')).toBe(false);
        expect(TabFiles.acceptsNewItems('/bob/Drafts')).toBe(true);
        expect(TabFiles.acceptsNewItems('/alice/Documents')).toBe(true);
    });
});

describe('TabFiles.applyHiddenRule', () => {
    it('hides a row renamed to a dot-name, or dims it when hidden files show', () => {
        window.trash_path = TRASH;
        mountListing(['a.txt', 'b.txt'], '/alice/Documents');
        window.user_preferences = { show_hidden_files: false };

        expect(TabFiles.applyHiddenRule($('.files .row').first(), '.a.txt')).toBe(false);
        expect($('.files .row')).toHaveLength(1);

        window.user_preferences = { show_hidden_files: true };
        expect(TabFiles.applyHiddenRule($('.files .row').first(), '.b.txt')).toBe(true);
        expect($('.files .row').first().hasClass('item-revealed')).toBe(true);
        TabFiles.applyHiddenRule($('.files .row').first(), 'b.txt');
        expect($('.files .row').first().hasClass('item-revealed')).toBe(false);
    });
});

describe('TabFiles "Shared by" column width', () => {
    const SHARED = 'puter://shared';

    beforeEach(() => {
        // Earlier suites stub applyColumnWidths out.
        vi.restoreAllMocks();
        window.shared_path = SHARED;
        window.trash_path = TRASH;
        mountListing([], SHARED);
        TabFiles.columnWidths = { name: null, sharedBy: 160, size: 100, modified: 120 };
        // jsdom lays nothing out; give the listing a width.
        vi.spyOn($.fn, 'width').mockImplementation(function () {
            return this.hasClass('files') ? 530 : 0;
        });
        vi.spyOn(TabFiles, 'fitItemNames').mockImplementation(() => {});
    });

    afterEach(() => vi.restoreAllMocks());

    it('leaves the auto-width name the larger part in a narrow listing', () => {
        TabFiles.applyColumnWidths();
        expect(TabFiles.columnGridTemplate).toBe('24px auto 4px 92px 4px 100px 4px 120px 4px 20px');
    });

    it('keeps its own width when another column is resized', () => {
        TabFiles.applyColumnWidths();
        TabFiles.adoptAppliedColumnWidths();
        expect(TabFiles.columnWidths.sharedBy).toBe(160);
    });

    it('leaves other columns room to resize as it is laid out', () => {
        expect(TabFiles.clampColumnWidth('size', 90)).toBe(90);
    });

    it('is resized only as far as it is laid out', () => {
        expect(TabFiles.clampColumnWidth('sharedBy', 200)).toBe(92);
    });
});

describe('TabFiles people filter across navigation', () => {
    const SHARED = 'puter://shared';
    const share = (name, sharer) => ({
        uid: name, name, path: `/${sharer}/${name}-uid/${name}`, is_dir: true, size: 0, modified: 0,
        shared_with_me: true, shared_by: sharer, owner: sharer,
    });
    const listed = () => $('.files .row').map((_, r) => r.getAttribute('data-name')).get().sort();

    beforeEach(() => {
        vi.restoreAllMocks();
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        window.trash_path = TRASH;
        window.shared_path = SHARED;
        window.byte_format = bytes => `${bytes} B`;
        window.puter = { fs: { readdir: vi.fn(async () => []) } };
        mountListing([], '/alice');
        $('.files-tab').prepend('<div class="shared-people-filter" hidden></div>');
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();
        TabFiles.sharerFilter = null;
        // jsdom has no layout to scroll.
        Element.prototype.scrollIntoView ??= () => {};
        vi.spyOn(TabFiles, 'listSharedView').mockImplementation(async () => [share('a', 'ann'), share('b', 'bob')]);
        vi.spyOn(TabFiles, 'applyColumnWidths').mockImplementation(() => {});
        vi.spyOn(TabFiles, 'renderItem').mockImplementation(async (file) => {
            $('.files').append(`<div class="row item" data-uid="${file.uid}" data-path="${file.path}" data-name="${file.name}"></div>`);
        });
    });

    afterEach(() => vi.restoreAllMocks());

    it('is still set on coming back out of a shared folder', async () => {
        await TabFiles.renderDirectory(SHARED);
        await TabFiles.setSharerFilter('bob');
        expect(listed()).toEqual(['b']);

        await TabFiles.renderDirectory('/bob/b-uid/b');
        await TabFiles.renderDirectory(SHARED);

        expect(TabFiles.sharerFilter).toBe('bob');
        expect(listed()).toEqual(['b']);
        expect($('.sharer-chip.active').attr('data-sharer')).toBe('bob');
    });

    it('gives way to show an item a share link or notification names', async () => {
        const uid = '5298098f-d8a2-41da-828f-867b9a7f0cce';
        TabFiles.listSharedView.mockImplementation(async () => [{ ...share('a', 'ann'), uid }, share('b', 'bob')]);
        await TabFiles.renderDirectory(SHARED);
        await TabFiles.setSharerFilter('bob');

        await TabFiles.selectSharedRows([`/ann/${uid}/a`]);

        expect(TabFiles.sharerFilter).toBeNull();
        expect(listed()).toEqual(['a', 'b']);
        expect($('.files .row.selected').attr('data-name')).toBe('a');
    });

    it('stays put when the named item is already shown', async () => {
        const uid = '5298098f-d8a2-41da-828f-867b9a7f0cce';
        TabFiles.listSharedView.mockImplementation(async () => [share('a', 'ann'), { ...share('b', 'bob'), uid }]);
        await TabFiles.renderDirectory(SHARED);
        await TabFiles.setSharerFilter('bob');

        await TabFiles.selectSharedRows([`/bob/${uid}/b`]);

        expect(TabFiles.sharerFilter).toBe('bob');
        expect($('.files .row.selected').attr('data-name')).toBe('b');
    });

    it('shows every folder to a drag that springs into Shared', async () => {
        await TabFiles.renderDirectory(SHARED);
        await TabFiles.setSharerFilter('bob');
        await TabFiles.renderDirectory('/bob/b-uid/b');

        window.an_item_is_being_dragged = true;
        try {
            await TabFiles.renderDirectory(SHARED);
        } finally {
            window.an_item_is_being_dragged = false;
        }

        expect(TabFiles.sharerFilter).toBeNull();
        expect(listed()).toEqual(['a', 'b']);
    });

    it('still filters when Shared fails to list again', async () => {
        await TabFiles.renderDirectory(SHARED);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        TabFiles.listSharedView.mockImplementation(async () => {
            throw new Error('offline');
        });

        await TabFiles.setSharerFilter('bob');

        expect(listed()).toEqual(['b']);
        expect($('.sharer-chip.active').attr('data-sharer')).toBe('bob');
        expect($('.files').text()).not.toContain("couldn't be opened");
    });

    it('still says a Shared it was asked to open could not be listed', async () => {
        await TabFiles.renderDirectory(SHARED);
        await TabFiles.renderDirectory('/alice/Documents');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        TabFiles.listSharedView.mockImplementation(async () => {
            throw new Error('offline');
        });

        await TabFiles.renderDirectory(SHARED);

        expect($('.files').text()).toContain("couldn't be opened");
    });

    it("clears once the user goes back to their own files", async () => {
        await TabFiles.renderDirectory(SHARED);
        await TabFiles.setSharerFilter('bob');

        await TabFiles.renderDirectory('/alice/Documents');
        await TabFiles.renderDirectory(SHARED);

        expect(TabFiles.sharerFilter).toBeNull();
        expect(listed()).toEqual(['a', 'b']);
    });
});

describe('TabFiles Remove from Shared', () => {
    const SHARED = 'puter://shared';

    beforeEach(() => {
        vi.restoreAllMocks();
        window.shared_path = SHARED;
        window.trash_path = TRASH;
        vi.spyOn(TabFiles, 'refreshKeepingSelection').mockImplementation(async () => {});
    });

    const removeFromShared = async () => {
        await TabFiles.generateContextMenuItems($('.files .row')[0], {});
        generateFileContextMenu.mock.lastCall[0].onRemovedFromShared();
    };

    it('lists Shared again, for the people filter and the empty notice', async () => {
        mountListing(['a'], SHARED);
        await removeFromShared();
        expect(TabFiles.refreshKeepingSelection).toHaveBeenCalledTimes(1);
    });

    it('leaves another folder the user has since opened alone', async () => {
        mountListing(['a'], '/alice/Documents');
        await removeFromShared();
        expect(TabFiles.refreshKeepingSelection).not.toHaveBeenCalled();
    });
});

describe('TabFiles sorting', () => {
    const entries = [
        { name: 'file10.txt', size: 5, modified: 3 },
        { name: 'dir10', is_dir: true, size: 0, modified: 1 },
        { name: 'file2.txt', size: 5, modified: 3 },
        { name: 'Beta', is_dir: true, size: 0, modified: 1 },
        { name: 'dir2', is_dir: true, size: 0, modified: 1 },
        { name: 'big.bin', size: 50, modified: 2 },
    ];
    const sorted = (column, direction) => {
        TabFiles.sortColumn = column;
        TabFiles.sortDirection = direction;
        return TabFiles.sortFiles(entries).map(e => e.name);
    };

    beforeEach(() => {
        TabFiles.currentPath = '/alice/Documents';
        window.shared_path = '/alice/Shared';
    });

    it('orders names with numbers by value, folders first', () => {
        expect(sorted('name', 'asc')).toEqual(['Beta', 'dir2', 'dir10', 'big.bin', 'file2.txt', 'file10.txt']);
    });

    it('breaks ties in size by name', () => {
        expect(sorted('size', 'asc')).toEqual(['Beta', 'dir2', 'dir10', 'file2.txt', 'file10.txt', 'big.bin']);
        expect(sorted('size', 'desc')).toEqual(['dir10', 'dir2', 'Beta', 'big.bin', 'file10.txt', 'file2.txt']);
    });

    it('shows trashed items by the name they had', () => {
        TabFiles.sortColumn = 'name';
        TabFiles.sortDirection = 'asc';
        const trashed = [
            { name: 'uid-b', metadata: JSON.stringify({ original_name: 'b.txt' }) },
            { name: 'uid-a', metadata: JSON.stringify({ original_name: 'a.txt' }) },
        ];
        expect(TabFiles.sortFiles(trashed).map(e => e.name)).toEqual(['uid-a', 'uid-b']);
    });

    it("keeps a renamed row among its sharer's in the Shared view", () => {
        window.shared_path = 'puter://shared';
        TabFiles.currentPath = 'puter://shared';
        TabFiles.sortColumn = 'shared_by';
        TabFiles.sortDirection = 'asc';
        const row = (name, sharer) => `<div class="item row" data-name="${name}" data-is_dir="0" data-shared_by="${sharer}"></div>`;
        document.body.innerHTML = `<div class="window"><div class="files-tab"><div class="files">
            ${row('beta.txt', 'alice')}${row('zeta.txt', 'alice')}${row('alpha.txt', 'bob')}
        </div></div></div>`;
        TabFiles.$el_window = $('.window');
        // beta.txt renamed to "zzz.txt": still Alice's, so still before Bob's.
        const $renamed = $('.files .row').eq(0).attr('data-name', 'zzz.txt');

        TabFiles.insertAtSortedPosition($renamed, { name: 'zzz.txt' });

        expect($('.files .row').map((_, r) => r.getAttribute('data-name')).get()).toEqual(['zeta.txt', 'zzz.txt', 'alpha.txt']);
    });

    it('puts an added row where a listing would', () => {
        TabFiles.sortColumn = 'size';
        TabFiles.sortDirection = 'asc';
        const listed = TabFiles.sortFiles(entries.filter(e => e.name !== 'file2.txt'));
        document.body.innerHTML = `<div class="window"><div class="files-tab"><div class="files">${listed.map(e => (
            `<div class="item row" data-name="${e.name}" data-is_dir="${e.is_dir ? 1 : 0}" data-size="${e.size}" data-modified="${e.modified}"></div>`
        )).join('')}</div></div></div>`;
        TabFiles.$el_window = $('.window');
        const $row = $('<div class="item row" data-name="file2.txt" data-is_dir="0"></div>').appendTo('.files');

        TabFiles.insertAtSortedPosition($row, { name: 'file2.txt', size: 5, modified: 3 });

        expect($('.files .row').map((_, r) => r.getAttribute('data-name')).get())
            .toEqual(['Beta', 'dir2', 'dir10', 'file2.txt', 'file10.txt', 'big.bin']);
    });
});

describe('TabFiles permanent delete', () => {
    beforeEach(() => {
        window.trash_path = TRASH;
        window.delete_item = vi.fn(async () => {});
        window.refresh_trash_state = vi.fn(async () => {});
    });

    it('asks about "this item" for one row and "these items" for several', async () => {
        const { default: UIDashboardDialog } = await import('./UIDashboardDialog.js');
        UIDashboardDialog.mockClear();
        UIDashboardDialog.mockResolvedValue(true);
        mountListing(['a', 'b'], TRASH);
        const rows = $('.files .row').toArray();

        await TabFiles.deleteRowsPermanently([rows[0]]);
        expect(UIDashboardDialog.mock.calls[0][0].message).toMatch(/this item/);
        expect(window.delete_item).toHaveBeenCalledTimes(1);

        await TabFiles.deleteRowsPermanently(rows);
        expect(UIDashboardDialog.mock.calls[1][0].message).toMatch(/these items/);
        expect(window.delete_item).toHaveBeenCalledTimes(3);
    });

    it('deletes nothing when cancelled', async () => {
        const { default: UIDashboardDialog } = await import('./UIDashboardDialog.js');
        UIDashboardDialog.mockResolvedValue(false);
        mountListing(['a'], TRASH);

        await TabFiles.deleteRowsPermanently($('.files .row').toArray());
        expect(window.delete_item).not.toHaveBeenCalled();
    });
});

describe('TabFiles name conflict', () => {
    it('leaves the item where it is when the dialog is dismissed', async () => {
        const { default: UIDashboardDialog } = await import('./UIDashboardDialog.js');
        UIDashboardDialog.mockResolvedValue(false);

        expect(await TabFiles.askNameConflict('a.txt', false)).toBe('cancel');
        expect(await TabFiles.askNameConflict('a.txt', true)).toBe('skip');
    });

    it('offers Replace all and Skip only for a batch', async () => {
        const { default: UIDashboardDialog } = await import('./UIDashboardDialog.js');
        UIDashboardDialog.mockClear();
        UIDashboardDialog.mockResolvedValue('replace');

        expect(await TabFiles.askNameConflict('a.txt', false)).toBe('replace');
        await TabFiles.askNameConflict('a.txt', true);

        const values = call => UIDashboardDialog.mock.calls[call][0].buttons.map(b => b.value);
        expect(values(0)).toEqual(['cancel', 'keep_both', 'replace']);
        expect(values(1)).toEqual(['skip', 'keep_both', 'replace_all', 'replace']);
    });
});

describe('TabFiles column widths that no longer fit', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        window.shared_path = 'puter://shared';
        window.trash_path = TRASH;
        mountListing([], '/alice/Documents');
        vi.spyOn($.fn, 'width').mockImplementation(function () {
            return this.hasClass('files') ? 1200 : 0;
        });
        vi.spyOn(TabFiles, 'fitItemNames').mockImplementation(() => {});
    });

    afterEach(() => vi.restoreAllMocks());

    it('lay out at the defaults beside an auto-width name', () => {
        TabFiles.columnWidths = { name: null, sharedBy: 160, size: 100, modified: 1800 };
        TabFiles.applyColumnWidths();
        expect(TabFiles.columnGridTemplate).toBe('24px auto 4px 100px 4px 120px 4px 20px');
        expect(TabFiles.columnWidths.modified).toBe(1800);
    });

    it('stay as saved while they fit', () => {
        TabFiles.columnWidths = { name: null, sharedBy: 160, size: 100, modified: 900 };
        TabFiles.applyColumnWidths();
        expect(TabFiles.columnGridTemplate).toBe('24px auto 4px 100px 4px 900px 4px 20px');
    });
});

describe('TabFiles names in a narrow listing', () => {
    it('are not cut to the name column a wider listing was given', () => {
        const name = 'Quarterly financial report final version.pdf';
        document.body.innerHTML = `
            <div class="window"><div class="files-tab">
                <div class="header"><div class="columns" style="display: none"></div></div>
                <div class="files files-list-view">
                    <div class="row item" data-name="${name}"><pre class="item-name"></pre></div>
                </div>
            </div></div>`;
        TabFiles.$el_window = $('.window');
        TabFiles.currentView = 'list';
        TabFiles.appliedColumnWidths = { name: 120, sharedBy: 160, size: 60, modified: 80 };

        TabFiles.fitItemNames($('.files .item-name'));

        expect($('.files .item-name').text()).toBe(name);
    });
});

describe('TabFiles names in an auto-width name column', () => {
    const mountNames = (names) => {
        document.body.innerHTML = `
            <div class="window"><div class="files-tab">
                <div class="header"><div class="columns"></div></div>
                <div class="files files-list-view">${names.map(name => `
                    <div class="row item" data-name="${name}">
                        <div class="item-name-wrapper" style="padding: 0 40px 0 0"><pre class="item-name" style="padding: 0 8px"></pre></div>
                    </div>`).join('')}
                </div>
            </div></div>`;
        TabFiles.$el_window = $('.window');
        TabFiles.currentView = 'list';
        TabFiles.appliedColumnWidths = { name: null, sharedBy: 160, size: 60, modified: 80 };
    };

    beforeEach(() => {
        // 10px a character; jsdom has no canvas.
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ measureText: text => ({ width: text.length * 10 }) });
    });

    afterEach(() => vi.restoreAllMocks());

    it('cut a long name in the middle to the room its wrapper leaves, keeping the end', () => {
        const long = `${'x'.repeat(60)} (1).txt`;
        mountNames([long, 'short.txt']);
        // 256px wrapper, less its 40px and the name's 16px of padding: 200px, 20 characters.
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(256);

        TabFiles.fitItemNames($('.files .item-name'));

        const [$long, $short] = $('.files .item-name').toArray().map(el => $(el));
        expect($long.text().length).toBeLessThanOrEqual(20);
        expect($long.text().length).toBeGreaterThan(15);
        expect($long.text()).toMatch(/^x+…x* \(1\)\.txt$/);
        expect($long.attr('title')).toBe(long);
        expect($short.text()).toBe('short.txt');
        expect($short.attr('title') ?? '').toBe('');
    });

    it('show the full name while the listing has no width yet', () => {
        const long = 'y'.repeat(80);
        mountNames([long]);
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(0);

        TabFiles.fitItemNames($('.files .item-name'));

        expect($('.files .item-name').text()).toBe(long);
    });
});

describe('TabFiles uploads', () => {
    beforeEach(async () => {
        vi.restoreAllMocks();
        window.trash_path = TRASH;
        window.active_uploads = {};
        window.actions_history = [];
        window.show_save_account_notice_if_needed = vi.fn();
        const { default: UIWindowProgress } = await import('../UIWindowProgress.js');
        UIWindowProgress.mockResolvedValue({ set_status: vi.fn(), set_progress: vi.fn(), close: vi.fn(), show_error: vi.fn() });
        window.puter = { fs: { upload: vi.fn(async (items, dest, callbacks) => {
            await callbacks.init('op1', { abort: vi.fn() });
            await callbacks.success([{ path: `${dest}/new.txt` }]);
        }) } };
        vi.spyOn(TabFiles, 'renderDirectory').mockImplementation(async () => {});
    });

    afterEach(() => vi.restoreAllMocks());

    it('into another folder leave the listing and its selection alone', async () => {
        mountListing(['a.txt', 'b.txt'], '/alice/Documents');
        $('.files .row').addClass('selected');

        TabFiles.uploadFiles([new File(['x'], 'new.txt')], '/alice/Documents/sub');
        await vi.waitFor(() => expect(window.actions_history).toHaveLength(1));

        expect(TabFiles.renderDirectory).not.toHaveBeenCalled();
        expect($('.files .row.selected')).toHaveLength(2);
    });

    it('that fail or are cancelled leave no rejection unhandled', async () => {
        mountListing(['a.txt'], '/alice/Documents');
        // Not a vi.fn(), which handles the promises it returns.
        let uploads = 0;
        window.puter.fs.upload = async (items, dest, callbacks) => {
            uploads++;
            await callbacks.init('op1', { abort: vi.fn() });
            await callbacks.abort('op1');
            throw { code: 'upload_aborted', message: 'Upload aborted.' };
        };
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);

        TabFiles.uploadFiles([new File(['x'], 'new.txt')], '/alice/Documents');
        await new Promise(resolve => setTimeout(resolve, 50));
        process.off('unhandledRejection', unhandled);

        expect(uploads).toBe(1);
        expect(unhandled).not.toHaveBeenCalled();
    });

    it('into the folder on screen list it again', async () => {
        mountListing(['a.txt'], '/alice/Documents');

        TabFiles.uploadFiles([new File(['x'], 'new.txt')], '/alice/Documents');
        await vi.waitFor(() => expect(TabFiles.renderDirectory).toHaveBeenCalledWith('/alice/Documents', { consistency: 'strong' }));
    });
});

describe('TabFiles refreshing a folder whose icons are slow to read', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        window.trash_path = TRASH;
        window.byte_format = bytes => `${bytes} B`;
        vi.spyOn(TabFiles, 'renderItem').mockImplementation(async (file) => {
            $('.files').append(`<div class="row item" data-uid="${file.uid}" data-path="${file.path}" data-name="${file.name}"></div>`);
        });
    });

    afterEach(() => vi.restoreAllMocks());

    it('keeps the rows up until the new ones can be drawn', async () => {
        mountListing(['old.txt'], '/alice/Documents');
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();
        window.puter = { fs: { readdir: vi.fn(async () => [
            { uid: 'w', name: 'site.weblink', path: '/alice/Documents/site.weblink', is_dir: false, size: 1, modified: 0 },
        ]) } };
        let finishIcon;
        itemIcon.mockImplementationOnce(() => new Promise(resolve => {
            finishIcon = resolve;
        }));

        const refresh = TabFiles.renderDirectory('/alice/Documents');
        await vi.waitFor(() => expect(finishIcon).toBeTypeOf('function'));
        expect($('.files .row').map((_, r) => r.getAttribute('data-path')).get()).toEqual(['/alice/Documents/old.txt']);

        finishIcon({ image: 'icon.svg', type: 'icon' });
        await refresh;
        expect($('.files .row').map((_, r) => r.getAttribute('data-name')).get()).toEqual(['site.weblink']);
    });
});

describe('TabFiles rows still waiting on their mkdir', () => {
    it('are not moved, cut or trashed', async () => {
        window.user = { username: 'alice', directories: {} };
        window.trash_path = TRASH;
        mountListing(['a.txt', 'New Folder'], '/alice/Documents');
        const [file, pending] = $('.files .row').toArray();
        pending.setAttribute('data-pending', '1');

        expect(await TabFiles.restructurableRows([file, pending])).toEqual([file]);
    });
});

describe('TabFiles folder menu', () => {
    const publishItem = items => items.find(item => item?.html === i18n('publish_as_website'));

    it("doesn't offer to publish a folder shared with the user to view", async () => {
        const { remember_shared_root } = await import('../../helpers/sharedAccess.js');
        window.user = { username: 'alice', directories: {} };
        window.trash_path = TRASH;
        window.shared_path = 'puter://shared';
        TabFiles.trashedNames ??= new Map();
        const viewOnly = '/bob/0e98/Photos';
        remember_shared_root({ path: viewOnly, mode: 'read', name: 'Photos' });
        TabFiles.currentPath = viewOnly;

        expect(publishItem(TabFiles.generateFolderContextMenu(viewOnly)).disabled).toBe(true);
    });

    it('offers to publish your own folder', () => {
        window.user = { username: 'alice', directories: {} };
        window.trash_path = TRASH;
        window.shared_path = 'puter://shared';
        TabFiles.trashedNames ??= new Map();
        TabFiles.unreadablePath = '/alice/Documents';

        expect(publishItem(TabFiles.generateFolderContextMenu('/alice/Documents')).disabled).toBe(false);
    });
});

describe('TabFiles opening a folder being renamed', () => {
    afterEach(() => vi.restoreAllMocks());

    it('opens it under its new name', async () => {
        mountListing(['New Folder'], '/alice/Documents');
        const row = $('.files .row')[0];
        row.setAttribute('data-is_dir', '1');
        let finishRename;
        row._pendingRename = new Promise((resolve) => {
            finishRename = resolve;
        });
        vi.spyOn(TabFiles, 'pushNavHistory').mockImplementation(() => {});
        vi.spyOn(TabFiles, 'renderDirectory').mockImplementation(async () => {});

        const opening = TabFiles.openRow(row);
        row.setAttribute('data-path', '/alice/Documents/Photos');
        finishRename();
        await opening;

        expect(TabFiles.renderDirectory).toHaveBeenCalledWith('/alice/Documents/Photos');
    });

    it('opens it anyway when the rename never reports back', async () => {
        vi.useFakeTimers();
        mountListing(['Photos'], '/alice/Documents');
        const row = $('.files .row')[0];
        row.setAttribute('data-is_dir', '1');
        row._pendingRename = new Promise(() => {});
        vi.spyOn(TabFiles, 'pushNavHistory').mockImplementation(() => {});
        vi.spyOn(TabFiles, 'renderDirectory').mockImplementation(async () => {});

        const opening = TabFiles.openRow(row);
        await vi.advanceTimersByTimeAsync(5000);
        await opening;
        vi.useRealTimers();

        expect(TabFiles.renderDirectory).toHaveBeenCalledWith('/alice/Documents/Photos');
    });
});

describe('TabFiles opening a file', () => {
    beforeEach(() => {
        window.trash_path = TRASH;
    });
    afterEach(() => {
        vi.restoreAllMocks();
        open_item.mockClear();
    });

    it('opens it in a new tab', async () => {
        const tab = { close: vi.fn() };
        vi.spyOn(window, 'open').mockReturnValue(tab);
        mountListing(['notes.txt'], '/alice/Documents');
        const row = $('.files .row')[0];

        await TabFiles.openRow(row);

        expect(window.open).toHaveBeenCalledWith('', '_blank');
        expect(open_item).toHaveBeenCalledWith({ item: row, newTab: tab });
    });

    it('opens no tab for a file in the Trash, which only explains why it can\'t open', async () => {
        vi.spyOn(window, 'open');
        mountListing(['notes.txt']);
        const row = $('.files .row')[0];

        await TabFiles.openRow(row);

        expect(window.open).not.toHaveBeenCalled();
        expect(open_item).toHaveBeenCalledWith({ item: row });
    });

    it('opens a tab for a shortcut in the Trash whose file is not', async () => {
        vi.spyOn(window, 'open').mockReturnValue({ close: vi.fn() });
        mountListing(['notes.txt']);
        const row = $('.files .row')[0];
        row.setAttribute('data-shortcut_to_path', '/alice/Documents/notes.txt');

        await TabFiles.openRow(row);

        expect(window.open).toHaveBeenCalledOnce();
    });
});

describe('TabFiles.folderMoved', () => {
    beforeEach(() => {
        TabFiles.$el_window = $('<div>');
    });

    it('points Back/Forward at a moved folder', () => {
        window.dashboard_nav_history = ['/alice', '/alice/A', '/alice/A/sub'];
        window.dashboard_nav_history_current_position = 0;
        TabFiles.folderMoved('/alice/A', '/alice/Docs/A');
        expect(window.dashboard_nav_history).toEqual(['/alice', '/alice/Docs/A', '/alice/Docs/A/sub']);
    });

    it('forgets a trashed folder, and what was inside it', () => {
        window.dashboard_nav_history = ['/alice', '/alice/A', '/alice/A/sub', '/alice/B'];
        window.dashboard_nav_history_current_position = 3;
        TabFiles.folderMoved('/alice/A', null);
        expect(window.dashboard_nav_history).toEqual(['/alice', '/alice/B']);
        expect(window.dashboard_nav_history_current_position).toBe(1);
    });

    it('keeps the folder on screen, and folds the same folder twice in a row', () => {
        window.dashboard_nav_history = ['/alice', '/alice/A', '/alice', '/alice/A'];
        window.dashboard_nav_history_current_position = 2;
        TabFiles.folderMoved('/alice/A', null);
        expect(window.dashboard_nav_history).toEqual(['/alice']);
        expect(window.dashboard_nav_history_current_position).toBe(0);

        window.dashboard_nav_history = ['/alice', '/alice/A'];
        window.dashboard_nav_history_current_position = 1;
        TabFiles.folderMoved('/alice/A', null);
        expect(window.dashboard_nav_history).toEqual(['/alice', '/alice/A']);
    });
});

describe('TabFiles keyboard', () => {
    /** Files listing `names`, its shortcuts bound as on the dashboard. */
    const mountKeyboard = (names) => {
        mountListing(names, '/alice/Documents');
        $('.files .row').each((i, row) => row.setAttribute('data-name', names[i]));
        TabFiles.typeSearchTerm = '';
        Element.prototype.scrollIntoView ??= () => {};
        vi.spyOn(TabFiles, 'isDashboardFilesActive').mockReturnValue(true);
        TabFiles.setupKeyboardShortcuts();
    };
    const press = (el, key, init = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
    const selected = () => $('.files .row.selected').toArray().map(r => r.getAttribute('data-path'));

    afterEach(() => {
        $(document).off('keydown.tabfiles');
        clearTimeout(TabFiles.typeSearchTimeout);
        vi.restoreAllMocks();
    });

    it('leaves the rows alone while a dashboard dialog is open over them', () => {
        mountKeyboard(['a.txt', 'b.txt']);
        $('.files .row').first().addClass('selected');
        $('.window').append('<div class="dashboard-dialog-overlay"><button class="ok">OK</button></div>');
        const button = $('.dashboard-dialog-overlay .ok')[0];
        button.focus();

        press(button, 'ArrowDown', { which: 40, keyCode: 40 });
        press(button, 'a', { which: 65, keyCode: 65, metaKey: true });

        expect(selected()).toEqual(['/alice/Documents/a.txt']);
    });

    it('leaves Alt and Cmd arrows to the browser', () => {
        mountKeyboard(['a.txt', 'b.txt']);
        $('.files .row').first().addClass('selected');

        const back = new KeyboardEvent('keydown', { key: 'ArrowLeft', which: 37, keyCode: 37, altKey: true, bubbles: true, cancelable: true });
        document.body.dispatchEvent(back);
        const down = new KeyboardEvent('keydown', { key: 'ArrowDown', which: 40, keyCode: 40, metaKey: true, bubbles: true, cancelable: true });
        document.body.dispatchEvent(down);

        expect(back.defaultPrevented).toBe(false);
        expect(down.defaultPrevented).toBe(false);
        expect(selected()).toEqual(['/alice/Documents/a.txt']);
        press(document.body, 'ArrowDown', { which: 40, keyCode: 40 });
        expect(selected()).toEqual(['/alice/Documents/b.txt']);
    });

    it('takes a space typed into a name as part of it', () => {
        mountKeyboard(['my notes.txt', 'my zebra.txt']);
        for ( const key of ['m', 'y', ' ', 'z'] ) press(document.body, key, { which: key.toUpperCase().charCodeAt(0) });
        expect(selected()).toEqual(['/alice/Documents/my zebra.txt']);
    });
});

describe('TabFiles folder menu', () => {
    const publishItem = (folderPath) => TabFiles.generateFolderContextMenu(folderPath)
        .find(item => item?.html === i18n('publish_as_website'));

    beforeEach(() => {
        mountListing([], '/alice/Documents');
        window.user = { username: 'alice' };
        window.trash_path = TRASH;
        window.shared_path = '/alice/Shared';
        window.file_templates = [];
        window.sites = [];
        TabFiles.trashedNames = new Map();
    });

    it('offers no second website for a folder that has one', () => {
        expect(publishItem('/alice/Documents/site').disabled).toBe(false);
        window.sites = [{ subdomain: 'mine', root_dir: { path: '/alice/Documents/site' } }];
        expect(publishItem('/alice/Documents/site').disabled).toBe(true);
        expect(publishItem('/alice/Documents/other').disabled).toBe(false);
    });
});

describe('TabFiles.followRename', () => {
    beforeEach(() => {
        mountListing(['a.txt', 'b.txt', 'c.txt'], '/alice/Documents');
        $('.files .row').each((_, row) => {
            row.setAttribute('data-name', row.getAttribute('data-path').split('/').pop());
            row.setAttribute('data-is_dir', '0');
        });
        TabFiles.sortColumn = 'name';
        TabFiles.sortDirection = 'asc';
    });

    it('puts a row renamed elsewhere where its new name sorts', () => {
        const $row = $('.files .row').first();
        $row.attr({ 'data-name': 'z.txt', 'data-path': '/alice/Documents/z.txt' });
        TabFiles.followRename($row, { name: 'z.txt', path: '/alice/Documents/z.txt', is_dir: false }, '/alice/Documents/a.txt');
        expect($('.files .row').toArray().map(row => row.getAttribute('data-name'))).toEqual(['b.txt', 'c.txt', 'z.txt']);
    });

    it('points Back/Forward at a folder renamed elsewhere', () => {
        window.dashboard_nav_history = ['/alice/Documents', '/alice/Documents/old/sub'];
        window.dashboard_nav_history_current_position = 0;
        const $row = $('.files .row').first();
        TabFiles.followRename($row, { name: 'new', path: '/alice/Documents/new', is_dir: true }, '/alice/Documents/old');
        expect(window.dashboard_nav_history).toEqual(['/alice/Documents', '/alice/Documents/new/sub']);
    });
});

describe('TabFiles listSharedView', () => {
    beforeEach(() => {
        window.user = { username: 'alice', directories: {} };
        TabFiles.pendingSharedLinks = null;
    });

    afterEach(() => vi.restoreAllMocks());

    it('marks a row shared through a team, and only that one', async () => {
        const team = { uid: 't-1', name: 'Acme', handle: 'acme' };
        window.puter = {
            fs: {
                listShared: vi.fn(async () => ({
                    items: [
                        {
                            entryUid: 'u-1',
                            name: 'a.txt',
                            path: '/bob/u-1/a.txt',
                            isDir: false,
                            mode: 'read',
                            issuer: 'bob',
                            owner: 'bob',
                        },
                        {
                            entryUid: 'u-2',
                            name: 'b.txt',
                            path: '/bob/u-2/b.txt',
                            isDir: false,
                            mode: 'read',
                            issuer: 'bob',
                            owner: 'bob',
                            holderTeam: team,
                        },
                    ],
                })),
            },
        };

        const rows = await TabFiles.listSharedView();

        expect(rows[0].holder_team).toBeUndefined();
        expect(rows[0]).toMatchObject({
            uid: 'u-1',
            shared_with_me: true,
            share_mode: 'read',
            shared_by: 'bob',
            owner: 'bob',
        });
        expect(rows[1].holder_team).toEqual(team);
    });

    it('merges the grants on one item into a single row', async () => {
        const team = { uid: 't-1', name: 'Acme', handle: 'acme' };
        const grant = { entryUid: 'u-1', name: 'a.txt', path: '/bob/u-1/a.txt', isDir: false, owner: 'bob' };
        window.puter = {
            fs: {
                listShared: vi.fn(async () => ({
                    items: [
                        { ...grant, mode: 'read', issuer: 'bob', holderTeam: team },
                        { ...grant, mode: 'manage', issuer: 'bob' },
                        { ...grant, mode: 'read', issuer: 'carol' },
                    ],
                })),
            },
        };

        const rows = await TabFiles.listSharedView();

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            uid: 'u-1',
            share_mode: 'manage',
            shared_by: 'bob',
            shared_by_all: ['bob', 'carol'],
            also_team_share: true,
        });
        expect(rows[0].holder_team).toBeUndefined();
    });
});

describe('TabFiles path field', () => {
    let UIDashboardDialog;

    /** The tab's real header and an empty listing, its listeners bound. */
    const mountHeader = (currentPath = '/alice/Documents') => {
        // Drag and drop is jQuery UI's, which isn't loaded here.
        $.fn.droppable ??= function () {
            return this;
        };
        $.fn.draggable ??= function () {
            return this;
        };
        document.body.innerHTML = `<div class="window">${TabFiles.html()}</div>`;
        TabFiles.$el_window = $('.window');
        TabFiles.currentPath = currentPath;
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();
        $('.path-breadcrumbs').html(TabFiles.renderPath(currentPath));
        TabFiles.bindPathEditor();
    };
    const editor = () => $('.path-editor')[0];
    const editing = () => $('.header .path').hasClass('path-editing');
    const keydown = (el, key) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));

    beforeEach(async () => {
        ({ default: UIDashboardDialog } = await import('./UIDashboardDialog.js'));
        UIDashboardDialog.mockClear();
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        window.trash_path = TRASH;
        window.shared_path = 'puter://shared';
        window.byte_format = bytes => `${bytes} B`;
        window.dashboard_nav_history = ['/alice/Documents'];
        window.dashboard_nav_history_current_position = 0;
        Element.prototype.scrollIntoView ??= () => {};
        window.puter = { fs: {
            readdir: vi.fn(async () => []),
            stat: vi.fn(async ({ path }) => {
                if ( path === '/alice/Pictures' ) return { path, is_dir: true };
                if ( path === '/alice/Pictures/cat.png' ) return { path, is_dir: false };
                throw { code: 'subject_does_not_exist' };
            }),
        } };
    });

    afterEach(() => {
        TabFiles.$el_window.off();
        $(document).off('keydown.tabfiles');
        vi.restoreAllMocks();
    });

    it('opens with the current path selected on a click past the crumbs', () => {
        mountHeader();

        $('.path-breadcrumbs')[0].click();

        expect(editing()).toBe(true);
        expect(document.activeElement).toBe(editor());
        expect(editor().value).toBe('/alice/Documents');
        expect(editor().selectionStart).toBe(0);
        expect(editor().selectionEnd).toBe('/alice/Documents'.length);
    });

    it('keeps a phone keyboard from rewriting the path, and offers Go', () => {
        mountHeader();

        expect(editor().getAttribute('autocorrect')).toBe('off');
        expect(editor().getAttribute('autocapitalize')).toBe('off');
        expect(editor().getAttribute('enterkeyhint')).toBe('go');
    });

    it('stays closed on a click on a crumb', () => {
        mountHeader();
        vi.spyOn(TabFiles, 'renderDirectory').mockResolvedValue();

        $('.path-breadcrumbs .dirname').first()[0].click();

        expect(editing()).toBe(false);
    });

    it('opens on a typed slash, holding just the slash', () => {
        mountHeader();
        vi.spyOn(TabFiles, 'isDashboardFilesActive').mockReturnValue(true);
        TabFiles.typeSearchTerm = '';
        TabFiles.setupKeyboardShortcuts();

        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', which: 191, bubbles: true }));

        expect(editing()).toBe(true);
        expect(editor().value).toBe('/');
    });

    it('goes into the folder typed, and Back returns', async () => {
        mountHeader();
        TabFiles.openPathEditor();
        editor().value = '../Pictures';

        await TabFiles.submitPathEditor();

        expect(TabFiles.currentPath).toBe('/alice/Pictures');
        expect(window.dashboard_nav_history).toEqual(['/alice/Documents', '/alice/Pictures']);
        expect(editing()).toBe(false);
    });

    it('goes to the root, which can\'t be looked up, from / or ..', async () => {
        for ( const typed of ['/', '..'] ) {
            mountHeader('/alice');
            TabFiles.openPathEditor();
            editor().value = typed;

            await TabFiles.submitPathEditor();

            expect(TabFiles.currentPath).toBe('/');
        }
        expect(window.puter.fs.stat).not.toHaveBeenCalled();
        expect(UIDashboardDialog).not.toHaveBeenCalled();
    });

    it('opens a typed file\'s folder with the file selected', async () => {
        mountHeader();
        window.puter.fs.readdir = vi.fn(async () => [{ name: 'cat.png', path: '/alice/Pictures/cat.png', is_dir: false, uid: 'u-cat', size: 1, modified: 0 }]);
        vi.spyOn(TabFiles, 'renderItem').mockImplementation(async (file) => {
            $('.files').append(`<div class="row item" data-uid="${file.uid}" data-path="${file.path}"></div>`);
        });
        TabFiles.openPathEditor();
        editor().value = '~/Pictures/cat.png';

        await TabFiles.submitPathEditor();

        expect(TabFiles.currentPath).toBe('/alice/Pictures');
        expect($('.files .row.selected').attr('data-path')).toBe('/alice/Pictures/cat.png');
    });

    it('moves the arrow keys\' starting row to a typed file in the folder on screen', async () => {
        mountHeader('/alice/Pictures');
        $('.files').html(['a.png', 'cat.png', 'z.png'].map(name => `<div class="row item" data-name="${name}" data-path="/alice/Pictures/${name}"></div>`).join(''));
        const [first, cat] = $('.files .row').toArray();
        first.classList.add('selected');
        window.latest_selected_item = first;
        TabFiles.openPathEditor();
        editor().value = 'cat.png';

        await TabFiles.submitPathEditor();

        expect($('.files .row.selected').toArray()).toEqual([cat]);
        expect(window.latest_selected_item).toBe(cat);
        expect(window.active_element).toBe(cat);
    });

    it('stays open, marked, on a path to nothing', async () => {
        mountHeader();
        const render = vi.spyOn(TabFiles, 'renderDirectory');
        TabFiles.openPathEditor();
        editor().value = '/alice/Gone';
        // The alert takes the focus, which must not close the field.
        UIDashboardDialog.mockImplementation(async () => {
            editor().blur();
            return true;
        });

        await TabFiles.submitPathEditor();

        expect(UIDashboardDialog.mock.calls[0][0].message).toContain('/alice/Gone');
        expect(render).not.toHaveBeenCalled();
        expect(editing()).toBe(true);
        expect(editor().getAttribute('aria-invalid')).toBe('true');
        expect(document.activeElement).toBe(editor());
    });

    it('takes the field back when the alert is dismissed', async () => {
        mountHeader();
        TabFiles.openPathEditor();
        editor().value = '/alice/Gone';
        UIDashboardDialog.mockImplementation(async () => {
            editor().blur();
            return false;
        });

        await TabFiles.submitPathEditor();

        expect(document.activeElement).toBe(editor());
        editor().blur();
        expect(editing()).toBe(false);
    });

    it('looks a path up once, however often Enter is pressed meanwhile', async () => {
        mountHeader();
        TabFiles.openPathEditor();
        editor().value = '/alice/Gone';
        UIDashboardDialog.mockResolvedValue(true);

        await Promise.all([TabFiles.submitPathEditor(), TabFiles.submitPathEditor()]);

        expect(window.puter.fs.stat).toHaveBeenCalledTimes(1);
        expect(UIDashboardDialog).toHaveBeenCalledTimes(1);
    });

    it('calls off a lookup on Escape, and takes a new path at once', async () => {
        mountHeader();
        const render = vi.spyOn(TabFiles, 'renderDirectory').mockResolvedValue();
        let settle;
        window.puter.fs.stat.mockImplementationOnce(() => new Promise(resolve => {
            settle = resolve;
        }));
        TabFiles.openPathEditor();
        editor().value = '/alice/Gone';

        const calledOff = TabFiles.submitPathEditor();
        keydown(editor(), 'Escape');
        TabFiles.openPathEditor();
        editor().value = '/alice/Pictures';
        await TabFiles.submitPathEditor();
        settle(undefined);
        await calledOff;

        expect(render.mock.calls).toEqual([['/alice/Pictures']]);
        expect(UIDashboardDialog).not.toHaveBeenCalled();
    });

    it('leaves Enter and Escape to an IME composing a name', () => {
        mountHeader();
        const submit = vi.spyOn(TabFiles, 'submitPathEditor').mockResolvedValue();
        TabFiles.openPathEditor();

        for ( const key of ['Enter', 'Escape'] ) {
            editor().dispatchEvent(new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true }));
            editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', keyCode: 229, bubbles: true }));
        }

        expect(submit).not.toHaveBeenCalled();
        expect(editing()).toBe(true);
    });

    it('gives the crumbs back on Escape or when it loses the focus', () => {
        mountHeader();
        TabFiles.openPathEditor();
        keydown(editor(), 'Escape');
        expect(editing()).toBe(false);

        TabFiles.openPathEditor();
        editor().blur();
        expect(editing()).toBe(false);
    });
});

describe('TabFiles.revealLinkedFile', () => {
    const NOTES_UID = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const notes = { uid: NOTES_UID, name: 'notes.txt', path: '/alice/Documents/notes.txt', is_dir: false, size: 10, modified: 0 };
    const other = { uid: 'f-2', name: 'todo.txt', path: '/alice/Documents/todo.txt', is_dir: false, size: 10, modified: 0 };

    beforeEach(() => {
        window.user = { username: 'alice', directories: {} };
        window.home_path = '/alice';
        window.trash_path = TRASH;
        window.shared_path = 'puter://shared';
        window.byte_format = bytes => `${bytes} B`;
        window.determine_website_url = () => null;
        window.dashboard_nav_history = [];
        window.dashboard_nav_history_current_position = -1;
        window.puter = { fs: {
            stat: vi.fn(async () => notes),
            readdir: vi.fn(async () => [other, notes]),
        } };
        $.fn.droppable ??= function () {
            return this;
        };
        mountListing([], '/alice');
        TabFiles.renderingDirectory = false;
        TabFiles.trashedNames ??= new Map();
    });

    const selectedUids = () => $('.files .row.selected').map((_, row) => row.getAttribute('data-uid')).get();

    it('opens the folder a file is in, with the file selected', async () => {
        await TabFiles.revealLinkedFile(NOTES_UID);

        expect(window.puter.fs.stat).toHaveBeenCalledWith({ uid: NOTES_UID, consistency: 'eventual' });
        expect(TabFiles.currentPath).toBe('/alice/Documents');
        expect(selectedUids()).toEqual([NOTES_UID]);
    });

    it('reads a path value as a path, from the home folder', async () => {
        await TabFiles.revealLinkedFile('~/Documents/notes.txt');

        expect(window.puter.fs.stat).toHaveBeenCalledWith({ path: '/alice/Documents/notes.txt', consistency: 'eventual' });
        expect(selectedUids()).toEqual([NOTES_UID]);
    });

    it('opens Shared for an item shared with the user directly', async () => {
        const shared = { ...notes, path: `/bob/${NOTES_UID}/notes.txt` };
        window.puter.fs.stat = vi.fn(async () => shared);
        const render = vi.spyOn(TabFiles, 'renderDirectory').mockResolvedValue();

        await TabFiles.revealLinkedFile(NOTES_UID);

        expect(render).toHaveBeenCalledWith('puter://shared', { skipUrlUpdate: true });
        expect(TabFiles.pendingSharedLinks).toEqual([shared.path]);
        render.mockRestore();
        TabFiles.pendingSharedLinks = null;
    });

    it('says the file wasn\'t found when the user can\'t reach it', async () => {
        window.puter.fs.stat = vi.fn(async () => {
            throw { code: 'subject_does_not_exist' };
        });
        const showError = vi.spyOn(TabFiles, 'showError').mockResolvedValue();

        await TabFiles.revealLinkedFile(NOTES_UID);

        expect(showError).toHaveBeenCalledWith(i18n('error_user_or_path_not_found'));
        expect(TabFiles.currentPath).toBe('/alice');
        showError.mockRestore();
    });
});
