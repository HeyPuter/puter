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

vi.mock('../UIDashboardDialog.js', async original => ({ ...await original(), default: vi.fn(async () => true) }));
vi.mock('../../UIWindowProgress.js', () => ({ default: vi.fn() }));
vi.mock('../../../services/uploadThumbnails/index.js', () => ({ createUploadThumbnailGenerator: () => 'generator' }));

globalThis.$ = jQuery;
globalThis.i18n = key => key;
window.html_encode = value => value;

const { default: UIDashboardDialog } = await import('../UIDashboardDialog.js');
const { default: UIWindowProgress } = await import('../../UIWindowProgress.js');
const { replaceFile } = await import('./replaceFile.js');

const ITEM = { uid: 'u1', path: '/alice/pier.jpg', name: 'pier.jpg' };
const MOVED = { uid: 'u1', path: '/alice/Moved/pier.jpg', name: 'pier.jpg', size: 3, modified: 2, thumbnail: 'https://thumb.test/old' };
const NOW = { uid: 'u1', path: '/alice/Moved/pier.jpg', name: 'pier.jpg', size: 9, modified: 5, type: 'image/jpeg', thumbnail: 'https://thumb.test/new' };

describe('replacing a file', () => {
    let write, progress, picked;

    beforeEach(() => {
        write = vi.fn(async (_path, _file, { init, start, progress: onProgress }) => {
            await init('op1', { abort: vi.fn() });
            await start('op1');
            await onProgress('op1', 40);
            return {};
        });
        progress = { set_status: vi.fn(), set_progress: vi.fn(), close: vi.fn(), show_error: vi.fn() };
        UIWindowProgress.mockImplementation(async () => progress);
        vi.stubGlobal('puter', { fs: { write, stat: vi.fn(async () => NOW).mockResolvedValueOnce(MOVED), listVersions: vi.fn(async () => ({ items: [] })) } });
        window.active_uploads = {};
        window.UIDashboardFileItemUpdate = vi.fn();
        window.dashboard_object = { previewOpen: true, previewCurrentUid: 'u1', showImagePreview: vi.fn(), refreshKeepingSelection: vi.fn(), librarySearch: { holdsChange: vi.fn(), refreshSoon: vi.fn() } };
        document.body.innerHTML = '<div class="item" data-uid="u1"></div><div class="item" data-uid="u2"></div>';
        picked = new File(['new'], 'IMG_2.jpeg', { type: 'image/jpeg' });
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function () {
            expect(this.accept).toBe('.jpg,.jpeg');
            if ( picked ) Object.defineProperty(this, 'files', { value: [picked] });
            this.dispatchEvent(new Event(picked ? 'change' : 'cancel'));
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        UIDashboardDialog.mockClear();
        UIWindowProgress.mockReset();
    });

    it('writes over the file where it is now, under its own name, and shows the new one', async () => {
        await replaceFile(ITEM);
        expect(write).toHaveBeenCalledWith('/alice/Moved/pier.jpg', picked, expect.objectContaining({ expectedUid: 'u1', overwrite: true, dedupeName: false, generateThumbnails: true }));
        expect(progress.set_progress).toHaveBeenCalledWith(40);
        expect(progress.close).toHaveBeenCalled();
        const [$rows, entry] = window.UIDashboardFileItemUpdate.mock.calls[0];
        expect($rows.toArray().map(row => row.dataset.uid)).toEqual(['u1']);
        expect(entry).toEqual({ uid: 'u1', size: 9, modified: 5, type: 'image/jpeg', thumbnail: 'https://thumb.test/new' });
        expect(window.dashboard_object.showImagePreview).toHaveBeenCalledTimes(1);
        expect(window.active_uploads).toEqual({});
        expect(UIDashboardDialog).not.toHaveBeenCalled();
    });

    it('doesn’t say that it failed when the file can’t be read after it', async () => {
        puter.fs.stat.mockReset().mockResolvedValueOnce(MOVED).mockRejectedValueOnce({ message: 'offline' });
        await replaceFile(ITEM);
        expect(write).toHaveBeenCalledTimes(1);
        expect(progress.show_error).not.toHaveBeenCalled();
        expect(progress.close).toHaveBeenCalledTimes(1);
        // What is on screen is the old one.
        expect(window.dashboard_object.refreshKeepingSelection).toHaveBeenCalledTimes(1);
        expect(window.dashboard_object.librarySearch.refreshSoon).toHaveBeenCalledTimes(1);
    });

    it('does nothing when no file is picked, or a different type isn’t confirmed', async () => {
        picked = null;
        await replaceFile(ITEM);
        picked = new File(['new'], 'notes.txt');
        UIDashboardDialog.mockResolvedValueOnce(false);
        await replaceFile(ITEM);
        expect(UIDashboardDialog).toHaveBeenCalledTimes(1);
        expect(write).not.toHaveBeenCalled();
    });

    it('shows why it failed, and nothing after a cancel', async () => {
        write.mockImplementationOnce(async (_path, _file, { init }) => {
            await init('op1', { abort: vi.fn() });
            throw { message: 'No space left' };
        });
        await replaceFile(ITEM);
        expect(progress.show_error).toHaveBeenCalledWith('library_replace_failed', 'No space left');

        progress.show_error.mockClear();
        write.mockImplementationOnce(async (_path, _file, { init }) => {
            const abort = vi.fn();
            await init('op2', { abort });
            UIWindowProgress.mock.calls.at(-1)[0].on_cancel();
            expect(abort).toHaveBeenCalled();
            throw { code: 'upload_aborted' };
        });
        await replaceFile(ITEM);
        expect(progress.show_error).not.toHaveBeenCalled();
        expect(window.UIDashboardFileItemUpdate).not.toHaveBeenCalled();
        expect(window.active_uploads).toEqual({});
    });

    it('says so when another file is at its path by the time it is written', async () => {
        write.mockImplementationOnce(async (_path, _file, { init }) => {
            await init('op1', { abort: vi.fn() });
            throw { status: 409, code: 'write_target_changed', message: 'Raw' };
        });
        await replaceFile(ITEM);
        expect(progress.show_error).toHaveBeenCalledWith('library_replace_failed', 'library_replace_moved');
        expect(window.UIDashboardFileItemUpdate).not.toHaveBeenCalled();
    });

    it('writes nothing where the old contents would be lost', async () => {
        puter.fs.listVersions.mockRejectedValueOnce({ code: 'versions_unavailable', message: 'Raw' });
        await replaceFile({ ...ITEM, uid: 'u-unkept' });
        expect(write).not.toHaveBeenCalled();
        expect(UIDashboardDialog).toHaveBeenCalledWith(expect.objectContaining({ message: 'library_no_versions_kept' }));
        // Nor when that can't be told.
        puter.fs.listVersions.mockRejectedValueOnce({ message: 'offline' });
        await replaceFile({ ...ITEM, uid: 'u-unknown' });
        expect(write).not.toHaveBeenCalled();
    });

    it('does not bring back a file that is gone', async () => {
        puter.fs.stat.mockReset().mockRejectedValue({ message: 'Not found' });
        await replaceFile(ITEM);
        expect(write).not.toHaveBeenCalled();
        expect(UIDashboardDialog).toHaveBeenCalledWith(expect.objectContaining({ message: 'Not found' }));
    });
});
