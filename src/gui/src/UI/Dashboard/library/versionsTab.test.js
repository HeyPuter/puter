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

globalThis.$ = jQuery;
globalThis.i18n = (key, vars) => (vars && ! Array.isArray(vars) ? `${key}(${Object.values(vars).join('|')})` : key);
window.byte_format = bytes => `${bytes} B`;

const { default: UIDashboardDialog } = await import('../UIDashboardDialog.js');
const { createVersionsTab, viewableType } = await import('./versionsTab.js');

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const version = (id, extra = {}) => ({ id, modified: 1767225600, size: 10, isCurrent: false, user: { username: 'ana' }, archived: false, ...extra });

describe('versions of a file', () => {
    let panel, fs, onRestored, onSettings, onLateError;
    const row = id => panel.querySelector(`[data-version="${id}"]`);
    const button = (id, key) => [...row(id).querySelectorAll('button')].find(node => node.textContent === key);
    const more = () => [...panel.querySelectorAll('button')].find(node => node.textContent === 'library_older_versions');
    const open = async (name = 'plan.pdf') => {
        const tab = createVersionsTab({
            panel,
            file: { uid: 'u1', path: `/alice/${name}`, name },
            person: username => Object.assign(document.createElement('span'), { textContent: username }),
            onRestored,
            onSettings,
            onLateError,
        });
        await tab.show();
        return tab;
    };

    beforeEach(() => {
        fs = {
            listVersions: vi.fn(async () => ({ items: [version('3', { isCurrent: true }), version('2', { user: null }), version('1', { archived: true })] })),
            read: vi.fn(async () => new Blob(['old'])),
            restoreVersion: vi.fn(async () => ({ uid: 'u1', path: '/alice/plan.pdf' })),
        };
        onRestored = vi.fn();
        onSettings = undefined;
        onLateError = vi.fn();
        vi.stubGlobal('puter', { fs });
        URL.createObjectURL = vi.fn(() => 'blob:1');
        URL.revokeObjectURL = vi.fn();
        panel = document.createElement('div');
        document.body.append(panel);
    });
    afterEach(() => {
        document.body.innerHTML = '';
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        UIDashboardDialog.mockClear();
    });

    it('says who made each one, which is current, and why one can’t be opened', async () => {
        await open();
        expect(row('3').textContent).toContain('ana');
        expect(row('3').querySelector('.library-version-current')).not.toBeNull();
        expect(button('3', 'restore')).toBeUndefined();
        expect(row('2').querySelector('.library-version-meta').textContent).toBe('10 B');
        expect(row('1').textContent).toContain('library_version_archived');
        expect([...row('1').querySelectorAll('button')].every(node => node.disabled)).toBe(true);
    });

    it('says that earlier ones take up storage, once there are any', async () => {
        await open();
        expect(panel.textContent).toContain('library_versions_storage');
        fs.listVersions.mockResolvedValueOnce({ items: [version('1', { isCurrent: true })] });
        await open();
        expect(panel.textContent).not.toContain('library_versions_storage');
    });

    it('pages with the cursor', async () => {
        fs.listVersions.mockResolvedValueOnce({ items: [version('3')], cursor: 'c1' });
        await open();
        fs.listVersions.mockResolvedValueOnce({ items: [version('2')] });
        more().click();
        await settle();
        expect(fs.listVersions.mock.calls.map(([{ uid, cursor }]) => [uid, cursor])).toEqual([['u1', undefined], ['u1', 'c1']]);
        expect(panel.querySelectorAll('.library-version')).toHaveLength(2);
        expect(more().hidden).toBe(true);
    });

    it('opens one in a tab as a type that can’t run scripts', async () => {
        const opened = { location: { replace: vi.fn() }, close: vi.fn() };
        vi.spyOn(window, 'open').mockReturnValue(opened);
        await open('notes.txt');
        button('2', 'open').click();
        await settle();
        // By uid: another file may be at the path by now.
        expect(fs.read).toHaveBeenCalledWith('u1', { version: '2' });
        expect(URL.createObjectURL.mock.calls[0][0].type).toBe('text/plain;charset=utf-8');
        expect(opened.location.replace).toHaveBeenCalledWith('blob:1');
        expect(opened.opener).toBeNull();
        expect([viewableType('a.svg'), viewableType('a.zip'), viewableType('a')]).toEqual([null, null, null]);
        expect(viewableType('a.html')).toBe('text/plain;charset=utf-8');
        expect(viewableType('a.jpg')).toBe('image/jpeg');
    });

    it('closes the tab again and says why when it can’t be read', async () => {
        const opened = { location: { replace: vi.fn() }, close: vi.fn() };
        vi.spyOn(window, 'open').mockReturnValue(opened);
        fs.read.mockRejectedValue({ code: 'version_archived', message: 'Archived' });
        await open();
        button('2', 'open').click();
        await settle();
        expect(opened.close).toHaveBeenCalled();
        expect(panel.querySelector('[role="alert"]').textContent).toBe('library_version_archived');
    });

    it('downloads one under a name with its date', async () => {
        let name;
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
            name = this.download;
        });
        await open();
        button('3', 'download').click();
        await settle();
        expect(name).toMatch(/^plan \d{4}-\d{2}-\d{2} \d{6}\.pdf$/);
    });

    it('gives the button its focus back after a read, unless it has moved on', async () => {
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        await open();
        const download = button('3', 'download');
        // Browsers take the focus off a button that gets disabled; jsdom doesn't.
        fs.read.mockImplementation(async () => {
            const other = document.body.appendChild(document.createElement('input'));
            other.focus();
            other.remove();
            return new Blob(['old']);
        });
        download.focus();
        download.click();
        await settle();
        expect(document.activeElement).toBe(download);
        fs.read.mockImplementation(async () => {
            button('2', 'open').focus();
            return new Blob(['old']);
        });
        download.click();
        await settle();
        expect(document.activeElement).toBe(button('2', 'open'));
    });

    it('names versions of the same minute, or second, differently', async () => {
        const downloads = [];
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
            downloads.push(this.download);
        });
        const at = 1767225600;
        fs.listVersions.mockResolvedValueOnce({ items: [version('4', { modified: at + 5 }), version('3', { modified: at })], cursor: 'c1' })
            .mockResolvedValueOnce({ items: [version('2', { modified: at })] });
        await open();
        more().click();
        await settle();
        const names = [...panel.querySelectorAll('.library-version button')].map(node => node.getAttribute('aria-label'));
        expect(names).toHaveLength(9);
        expect(new Set(names).size).toBe(9);
        const dates = [...panel.querySelectorAll('.library-version-date')].map(node => node.textContent);
        expect(new Set(dates).size).toBe(3);
        UIDashboardDialog.mockResolvedValueOnce(false);
        button('2', 'restore').click();
        expect(UIDashboardDialog.mock.calls[0][0].message).toBe(`library_restore_confirm(${dates[2]})`);
        await settle();
        for ( const id of ['4', '3', '2'] ) {
            button(id, 'download').click();
            await settle();
        }
        expect(downloads.map(name => name.replace(/^plan .{10} \d{4}/, ''))).toEqual(['05.pdf', '00.pdf', '00 (2).pdf']);
    });

    it('restores one after asking, then lists them again', async () => {
        await open();
        UIDashboardDialog.mockResolvedValueOnce(false);
        button('2', 'restore').click();
        await settle();
        expect(fs.restoreVersion).not.toHaveBeenCalled();
        button('2', 'restore').click();
        await settle();
        expect(fs.restoreVersion).toHaveBeenCalledWith({ uid: 'u1', version: '2' });
        expect(onRestored).toHaveBeenCalledWith({ uid: 'u1', path: '/alice/plan.pdf' });
        expect(fs.listVersions).toHaveBeenCalledTimes(2);
    });

    it('reports a restore that fails after the dialog closed', async () => {
        const tab = await open();
        let fail;
        fs.restoreVersion.mockImplementationOnce(() => new Promise((_resolve, reject) => {
            fail = () => reject({ message: 'offline' });
        }));
        button('2', 'restore').click();
        await settle();
        tab.destroy();
        fail();
        await settle();
        expect(onLateError).toHaveBeenCalledExactlyOnceWith('plan.pdf: offline');
    });

    it('can be opened again after it failed to load', async () => {
        fs.listVersions.mockRejectedValueOnce({ message: 'offline' });
        const tab = await open();
        expect(panel.querySelector('[role="alert"]').textContent).toBe('offline');
        fs.listVersions.mockRejectedValueOnce({ message: 'offline' });
        await tab.show();
        panel.querySelector('button').click();
        await settle();
        expect(row('3')).not.toBeNull();
    });

    it('doesn’t say that a restore failed when only the list can’t be loaded after it', async () => {
        await open();
        fs.listVersions.mockRejectedValueOnce({ message: 'offline' });
        button('2', 'restore').click();
        await settle();
        expect(onRestored).toHaveBeenCalledTimes(1);
        expect(panel.querySelector('[role="alert"]').textContent).toBe('library_restored_no_list offline');
        // The old list has another version as the current one.
        expect(row('3')).toBeNull();
        expect(document.activeElement.textContent).toBe('retry');
        document.activeElement.click();
        await settle();
        expect(row('3').contains(document.activeElement)).toBe(true);
    });

    it('says when the file’s owner doesn’t have versions', async () => {
        fs.listVersions.mockRejectedValueOnce({ code: 'not_enabled', message: 'Not found' });
        await open();
        expect(panel.textContent).toBe('library_no_versions_kept');
    });

    it('leads its owner to the setting where none are kept', async () => {
        onSettings = vi.fn();
        fs.listVersions.mockRejectedValueOnce({ code: 'versions_unavailable' });
        await open();
        panel.querySelector('button').click();
        expect(onSettings).toHaveBeenCalledOnce();
    });
});
