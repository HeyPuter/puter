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

vi.mock('./ContextMenu/ContextMenu.js', () => ({ isTouchPrimaryDevice: () => false }));
vi.mock('../../helpers/itemIcon.js', () => ({ default: vi.fn(async () => ({ image: 'icon.svg' })) }));
vi.mock('../../helpers/shareTeams.js', () => ({ teams_for_sharing: vi.fn(async () => []) }));
// The field's choice, and the dialog's hook into it, for tests to drive.
const picked = { recipient: null, onChange: null };
vi.mock('../../helpers/shareRecipientPicker.js', () => ({
    default: ({ onChange }) => {
        picked.onChange = onChange;
        return { destroy () {}, recipient: () => picked.recipient, setTeams () {}, clear () {}, remember () {} };
    },
}));

globalThis.$ = jQuery;
globalThis.jQuery = jQuery;
globalThis.i18n = (key, args) => (args && ! Array.isArray(args) ? `${key}:${JSON.stringify(args)}` : key);
globalThis.html_encode = (value) => String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
window.html_encode = globalThis.html_encode;
window.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.def = globalThis.def ?? (value => value);
globalThis.use = globalThis.use ?? (() => class {});

const { default: UIShareModal } = await import('./UIShareModal.js');
const { unshareAnswering, allRefused, refusing } = await import('../../../tests/fixtures/sdkUnshare.js');

const settle = async () => {
    for ( let i = 0; i < 5; i++ ) await new Promise(resolve => setTimeout(resolve, 0));
};

beforeEach(() => {
    picked.recipient = null;
    window.user = { username: 'alice' };
    globalThis.puter = {
        fs: {
            getShares: vi.fn(async () => []),
            share: vi.fn(async ({ paths }) => paths.map(p => ({ path: p }))),
            unshare: vi.fn(async () => ({})),
            stat: vi.fn(async () => ({ uid: 'u' })),
        },
    };
});

afterEach(() => {
    document.body.innerHTML = '';
});

describe('UIShareModal links that need no account', () => {
    const DAY = 24 * 60 * 60 * 1000;
    let link;
    const access = () => $('.share-modal-link-access');
    const expiry = () => $('.library-link-expiry-choice');
    const days = iso => Math.round((new Date(iso).getTime() - Date.now()) / DAY);
    const shared = () => puter.fs.share.mock.calls.at(-1)[0];

    beforeEach(() => {
        window.gui_params = { file_library: { publicLinks: true } };
        window.copy_to_clipboard = vi.fn(async () => {});
        link = null;
        puter.fs.share = vi.fn(async ({ paths, recipient, mode, expiresAt }) => {
            link = { anyone: true, mode, requireAccount: recipient.requireAccount ?? true, ...(recipient.requireAccount === false ? { url: 'https://puter.test/s/tok', expiresAt } : {}) };
            return paths.map(path => ({ ...link, path }));
        });
        puter.fs.getShares = vi.fn(async () => (link ? [link] : []));
        puter.fs.unshare = vi.fn(async () => {
            link = null;
            return { failed: [] };
        });
    });
    afterEach(() => {
        delete window.gui_params;
    });

    it('are not offered unless the deployment has them, or on an item that is not yours', async () => {
        window.gui_params = {};
        UIShareModal({ path: '/alice/a.txt' });
        await settle();
        expect($('.share-modal-link-access option[value="public"], .library-link-expiry')).toHaveLength(0);
        document.body.innerHTML = '';
        window.gui_params = { file_library: { publicLinks: true } };
        UIShareModal({ path: '/bob/a.txt' });
        await settle();
        expect($('.share-modal-general, .library-link-expiry')).toHaveLength(0);
    });

    it('open the item to view for 30 days, and copy the address the server gave', async () => {
        UIShareModal({ path: '/alice/a.txt', fsentry: { uid: 'u1' } });
        await settle();
        expect($('.library-link-expiry').prop('hidden')).toBe(true);
        access().val('public').trigger('change');
        await settle();
        expect(shared()).toMatchObject({ paths: ['/alice/a.txt'], recipient: { anyone: true, requireAccount: false }, mode: 'read' });
        expect(days(shared().expiresAt)).toBe(30);
        expect(access().val()).toBe('public');
        // View only.
        expect($('.share-modal-link-mode').prop('hidden')).toBe(true);
        expect($('.library-link-expiry').prop('hidden')).toBe(false);
        $('.share-modal-copy-link').trigger('click');
        await settle();
        expect(window.copy_to_clipboard).toHaveBeenCalledWith('https://puter.test/s/tok');
    });

    it('change when they expire: in days, on a date, or never', async () => {
        link = { anyone: true, mode: 'read', requireAccount: false, url: 'x', expiresAt: null };
        UIShareModal({ path: '/alice/a.txt' });
        await settle();
        expect(expiry().val()).toBe('never');
        expiry().val('7')[0].dispatchEvent(new Event('change'));
        await settle();
        expect(days(shared().expiresAt)).toBe(7);
        expect(expiry().val()).toBe('current');

        expiry().val('date')[0].dispatchEvent(new Event('change'));
        const [input] = $('.library-link-expiry-date');
        expect(input.hidden).toBe(false);
        const calls = puter.fs.share.mock.calls.length;
        input.value = '2001-01-01';
        input.dispatchEvent(new Event('change'));
        input.dispatchEvent(new Event('blur'));
        expect(input.getAttribute('aria-invalid')).toBe('true');
        expect(puter.fs.share.mock.calls.length).toBe(calls);
        const [, max] = [input.min, input.max];
        input.value = max;
        input.dispatchEvent(new Event('change'));
        input.dispatchEvent(new Event('blur'));
        await settle();
        const last = new Date(shared().expiresAt);
        expect(last.getTime()).toBeLessThan(Date.now() + 365 * DAY);
        expect([last.getHours(), last.getMinutes()]).toEqual([23, 59]);

        expiry().val('never')[0].dispatchEvent(new Event('change'));
        await settle();
        expect(shared().expiresAt).toBeNull();
    });

    it('can be turned off, or into a link that needs an account', async () => {
        link = { anyone: true, mode: 'read', requireAccount: false, url: 'x', expiresAt: null };
        UIShareModal({ path: '/alice/a.txt', fsentry: { uid: 'u1' } });
        await settle();
        access().val('anyone').trigger('change');
        await settle();
        expect(shared()).toEqual({ paths: ['/alice/a.txt'], recipient: { anyone: true }, mode: 'read' });
        $('.share-modal-copy-link').trigger('click');
        await settle();
        expect(window.copy_to_clipboard.mock.calls[0][0]).not.toBe('x');
        access().val('restricted').trigger('change');
        await settle();
        expect(puter.fs.unshare).toHaveBeenCalledWith({ paths: ['/alice/a.txt'], recipient: { anyone: true } });
        expect(access().val()).toBe('restricted');
    });

    it('say when they have expired', async () => {
        link = { anyone: true, mode: 'read', requireAccount: false, url: 'x', expiresAt: '2020-01-01T00:00:00Z' };
        UIShareModal({ path: '/alice/a.txt' });
        await settle();
        expect($('.share-modal-general-note').text()).toBe(i18n('library_link_expired_note'));
    });

    it('are shown as off, not as an account link, once the deployment stops offering them', async () => {
        window.gui_params = {};
        link = { anyone: true, mode: 'read', requireAccount: false, url: 'x', expiresAt: null };
        UIShareModal({ path: '/alice/a.txt', fsentry: { uid: 'u1' } });
        await settle();
        expect(access()[0].value).toBe('public');
        // Shown, not offered again.
        expect($('.share-modal-link-access option[value="public"]').prop('disabled')).toBe(true);
        expect($('.library-link-expiry')).toHaveLength(0);
        expect($('.share-modal-general-note').text()).toBe(i18n('library_link_public_off_note'));
        expect($('.share-modal-general-icon-open')).toHaveLength(0);
        // The account link is another address, and opens nothing here.
        expect($('.share-modal-copy-link').prop('hidden')).toBe(true);
        access().val('public').trigger('change');
        await settle();
        expect(puter.fs.share).not.toHaveBeenCalled();

        access().val('restricted').trigger('change');
        await settle();
        expect(puter.fs.unshare).toHaveBeenCalledWith({ paths: ['/alice/a.txt'], recipient: { anyone: true } });
        expect(access().val()).toBe('restricted');
        expect($('.share-modal-copy-link').prop('hidden')).toBe(false);

        link = { anyone: true, mode: 'read', requireAccount: false, url: 'x', expiresAt: null };
        document.body.innerHTML = '';
        UIShareModal({ path: '/alice/a.txt', fsentry: { uid: 'u1' } });
        await settle();
        access().val('anyone').trigger('change');
        await settle();
        expect(shared()).toEqual({ paths: ['/alice/a.txt'], recipient: { anyone: true }, mode: 'read' });
        expect(access().val()).toBe('anyone');
    });

    it('leave someone else’s item with its own link to copy', async () => {
        link = { anyone: true, mode: 'read', requireAccount: false, expiresAt: null };
        UIShareModal({ path: '/bob/a.txt', fsentry: { uid: 'u1' } });
        await settle();
        $('.share-modal-copy-link').trigger('click');
        await settle();
        expect($('.share-modal-copy-link').prop('hidden')).toBe(false);
        expect(window.copy_to_clipboard.mock.calls[0][0]).toContain('u1');
    });

    it('say how many items got one when some were refused', async () => {
        const all = Array.from({ length: 51 }, (_, i) => `/alice/f${i}`);
        const { share } = puter.fs;
        puter.fs.share = vi.fn(async request => (await share(request)).filter(({ path }) => path !== '/alice/f3'));
        UIShareModal({ items: all.map(path => ({ path })) });
        await settle();
        access().val('public').trigger('change');
        await settle();
        expect($('.share-modal-status').hasClass('share-modal-status-error')).toBe(true);
        expect($('.share-modal-status').text()).toBe('Link access changed on 50 of 51 items');
        // Too many to list again, so this is what stays on screen.
        expect(access()[0].value).toBe('mixed');
        expect($('.share-modal-copy-link').prop('hidden')).toBe(true);

        // Or when a later request failed.
        puter.fs.share.mockImplementationOnce(share).mockRejectedValueOnce({ code: 'too_many_requests', message: 'Too many requests' });
        access().val('public').trigger('change');
        await settle();
        expect($('.share-modal-status').text()).toBe('Link access changed on 50 of 51 items. Too many requests');
    });

    it('report a refusal, and an upgrade when the plan lacks them', async () => {
        UIShareModal({ path: '/alice/a.txt' });
        await settle();
        puter.fs.share.mockRejectedValueOnce({ code: 'forbidden', message: 'Your team does not allow these links' });
        access().val('public').trigger('change');
        await settle();
        expect($('.share-modal-status').text()).toBe('Your team does not allow these links');
        expect(access().val()).toBe('restricted');
        puter.fs.share.mockRejectedValueOnce({ code: 'subscription_required', message: 'x' });
        access().val('public').trigger('change');
        await settle();
        expect($('.share-modal-status').text()).toBe(i18n('share_link_requires_plan'));
    });

    it('copy every address of a selection, and only those', async () => {
        const urls = { '/alice/a': 'https://puter.test/s/a', '/alice/b': 'https://puter.test/s/b' };
        puter.fs.getShares = vi.fn(async path => [{ anyone: true, mode: 'read', requireAccount: false, url: urls[path], expiresAt: null }]);
        UIShareModal({ items: Object.keys(urls).map(path => ({ path })) });
        await settle();
        expect($('.share-modal-copy-link').prop('hidden')).toBe(false);
        $('.share-modal-copy-link').trigger('click');
        await settle();
        expect(window.copy_to_clipboard).toHaveBeenCalledWith('https://puter.test/s/a\nhttps://puter.test/s/b');
        document.body.innerHTML = '';
        puter.fs.getShares = vi.fn(async () => []);
        UIShareModal({ items: Object.keys(urls).map(path => ({ path })) });
        await settle();
        expect($('.share-modal-copy-link').prop('hidden')).toBe(true);
    });
});

describe('UIShareModal links that add files', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const MB = 1024 ** 2;
    const GB = 1024 ** 3;
    const FOLDER = { path: '/alice/photos', fsentry: { uid: 'f1', is_dir: true } };
    const say = (key, vars) => i18n(key, vars ?? [], false);
    /** What the server has for the folder. */
    let view;
    let upload;
    const section = () => $('.library-upload-link');
    const access = () => $('.library-upload-link-access');
    const viewing = () => $('.share-modal-link-access');
    const note = () => $('.library-upload-link .share-modal-general-note').text();
    const status = () => $('.share-modal-status').text();
    const press = async (text) => {
        $('.library-upload-link button').filter((_, el) => el.textContent === say(text))[0].click();
        await settle();
    };
    const choose = async (value) => {
        access().val(value)[0].dispatchEvent(new Event('change'));
        await settle();
    };
    const control = label => $(`#${$('.library-upload-link label').filter((_, el) => el.textContent === say(label)).attr('for')}`)[0];
    const fill = (label, value) => {
        control(label).value = value;
        control(label).dispatchEvent(new Event('input', { bubbles: true }));
    };
    const submit = async () => {
        $('.library-upload-link form')[0].dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await settle();
    };
    const open = async (options = FOLDER) => {
        document.body.innerHTML = '';
        UIShareModal(options);
        await settle();
    };
    const shared = () => puter.fs.share.mock.calls.at(-1)[0];
    const link = (changes = {}) => ({
        anyone: true, requireAccount: false, mode: 'upload', path: FOLDER.path, url: 'https://puter.test/s/up',
        title: null, maxFileSize: GB, maxFiles: 100, maxTotalSize: 10 * GB,
        received: { files: 0, bytes: 0 }, expiresAt: new Date(Date.now() + 14 * DAY).toISOString(), ...changes,
    });

    beforeEach(() => {
        window.gui_params = {
            file_library: { publicLinks: true, uploadLinks: true },
            upload_link_limits: {
                lifetimeMs: { default: 14 * DAY, most: 90 * DAY },
                titleLength: 100,
                maxFileSize: { default: GB, most: 5 * GB },
                maxFiles: { default: 100, most: 10_000 },
                maxTotalSize: { default: 10 * GB, most: 100 * GB },
            },
        };
        window.byte_format = bytes => (bytes >= GB ? `${(bytes / GB).toFixed(2)} GB` : `${(bytes / MB).toFixed(2)} MB`);
        window.copy_to_clipboard = vi.fn(async () => {});
        view = upload = null;
        puter.fs.getShares = vi.fn(async () => [view, upload].filter(Boolean));
        puter.fs.share = vi.fn(async ({ path, paths = [path], recipient, mode, rotate, ...rest }) => {
            if ( mode === 'upload' ) {
                const isNew = ! upload;
                upload = { ...(upload ?? link()), ...rest, ...(rotate ? { url: 'https://puter.test/s/new' } : {}) };
                return [{ ...upload, isNew }];
            }
            view = { anyone: true, mode, requireAccount: recipient.requireAccount ?? true, url: 'https://puter.test/s/view', ...rest };
            return paths.map(path => ({ ...view, path }));
        });
        puter.fs.unshare = vi.fn(async ({ mode }) => {
            if ( mode !== 'upload' ) view = null;
            if ( (mode ?? 'upload') === 'upload' ) upload = null;
            return { failed: [] };
        });
    });
    afterEach(() => {
        delete window.gui_params;
    });

    it('change nothing and ask for nothing while the account has them off', async () => {
        const dialog = async () => {
            await open();
            return $('.share-modal')[0].outerHTML.replace(/share-modal-items-\d+|library-link-expiry-\d+/g, '');
        };
        window.gui_params.file_library.uploadLinks = false;
        const off = await dialog();
        window.gui_params.file_library = { publicLinks: true };
        delete window.gui_params.upload_link_limits;
        expect(await dialog()).toBe(off);
        expect(section()).toHaveLength(0);
        expect(puter.fs.getShares.mock.calls).toEqual([[FOLDER.path], [FOLDER.path]]);
        expect(puter.fs.stat).not.toHaveBeenCalled();

        view = { anyone: true, mode: 'read', requireAccount: true };
        await open();
        viewing().val('restricted').trigger('change');
        await settle();
        expect(puter.fs.unshare).toHaveBeenCalledWith({ paths: [FOLDER.path], recipient: { anyone: true } });
    });

    it('are for one folder of your own', async () => {
        await open({ path: '/alice/a.txt', fsentry: { uid: 'u1', is_dir: false } });
        expect(section()).toHaveLength(0);
        await open({ ...FOLDER, path: '/bob/photos' });
        expect(section()).toHaveLength(0);
        await open({ items: [FOLDER, { path: '/alice/other' }] });
        expect(section()).toHaveLength(0);
        // The rows of a selection don't say what they are; the lookup for the item's own link does.
        puter.fs.stat = vi.fn(async () => ({ uid: 'f1', is_dir: true }));
        await open({ items: [{ path: FOLDER.path }] });
        expect(section().prop('hidden')).toBe(false);
        expect(puter.fs.stat).toHaveBeenCalledTimes(1);
    });

    it('are made with the limits on screen, and copied', async () => {
        await open();
        expect(access().val()).toBe('off');
        await choose('on');
        expect(puter.fs.share).not.toHaveBeenCalled();
        expect($('.library-upload-limits').prop('hidden')).toBe(true);
        expect(section().text()).toContain(say('library_upload_who_note', { username: 'alice' }));
        fill('library_upload_title', ' Photos from Saturday ');
        await submit();
        const { expiresAt, ...rest } = shared();
        expect(rest).toEqual({
            uid: 'f1', recipient: { anyone: true, requireAccount: false }, mode: 'upload',
            title: 'Photos from Saturday', maxFileSize: GB, maxFiles: 100, maxTotalSize: 10 * GB,
        });
        const end = new Date(expiresAt);
        expect(Math.floor((end.getTime() - Date.now()) / DAY)).toBe(14);
        expect([end.getHours(), end.getMinutes()]).toEqual([23, 59]);
        expect(status()).toBe(say('library_upload_made'));
        expect(access().val()).toBe('on');
        expect(section().text()).toContain('Photos from Saturday');
        expect(section().text()).toContain(say('library_upload_nothing_received'));
        await press('library_upload_copy');
        expect(window.copy_to_clipboard).toHaveBeenCalledWith('https://puter.test/s/up');
        // The other link is another one.
        expect(viewing().val()).toBe('restricted');
        $('.share-modal-copy-link').trigger('click');
        await settle();
        expect(window.copy_to_clipboard.mock.calls.at(-1)[0]).toContain('f1');
    });

    it('take limits up to what is allowed, in either unit', async () => {
        await open();
        await choose('on');
        fill('library_upload_max_file', '6');
        fill('library_upload_max_files', '1.5');
        control('library_upload_until').value = '2001-01-01';
        await submit();
        expect(puter.fs.share).not.toHaveBeenCalled();
        // Out of sight they would be a mystery.
        expect($('.library-upload-limits').prop('hidden')).toBe(false);
        expect(['library_upload_until', 'library_upload_max_file', 'library_upload_max_files', 'library_upload_max_total']
            .map(label => control(label).getAttribute('aria-invalid'))).toEqual(['true', 'true', 'true', 'false']);

        fill('library_upload_max_file', '250');
        $('.library-upload-unit').first().val(MB)[0].dispatchEvent(new Event('input', { bubbles: true }));
        fill('library_upload_max_files', '10000');
        expect($('.library-upload-limits-toggle').text()).toContain('Up to 10,000 files, 250 MB each, 10 GB in all');
        control('library_upload_until').value = control('library_upload_until').max;
        await submit();
        expect(shared()).toMatchObject({ maxFileSize: 250 * MB, maxFiles: 10_000, maxTotalSize: 10 * GB });
        expect(new Date(shared().expiresAt).getTime()).toBeLessThan(Date.now() + 90 * DAY);
    });

    it('are changed in what was changed only', async () => {
        upload = link({ title: 'Old', maxFileSize: 1_234_567, received: { files: 3, bytes: 5 * MB } });
        await open();
        expect(section().text()).toContain('Received: 3 of 100 files, 5 MB of 10 GB');
        await press('library_upload_change');
        await submit();
        expect(puter.fs.share).not.toHaveBeenCalled();
        await press('library_upload_change');
        fill('library_upload_title', '');
        fill('library_upload_max_files', '200');
        await submit();
        expect(shared()).toEqual({ uid: 'f1', recipient: { anyone: true, requireAccount: false }, mode: 'upload', title: null, maxFiles: 200 });
        expect(status()).toBe(say('library_upload_changed'));

        // It ended meanwhile, so this made another.
        upload = null;
        await press('library_upload_change');
        fill('library_upload_max_files', '300');
        await submit();
        expect(status()).toBe(say('library_upload_replaced'));
    });

    it('get another address once that is confirmed', async () => {
        upload = link();
        await open();
        await press('library_upload_new_address');
        expect(puter.fs.share).not.toHaveBeenCalled();
        await press('cancel');
        await press('library_upload_new_address');
        $('.library-upload-link .share-modal-btn-danger')[0].click();
        await settle();
        expect(shared()).toEqual({ uid: 'f1', recipient: { anyone: true, requireAccount: false }, mode: 'upload', rotate: true });
        await press('library_upload_copy');
        expect(window.copy_to_clipboard).toHaveBeenCalledWith('https://puter.test/s/new');
    });

    it('end without the link that opens the folder, and the other way round', async () => {
        view = { anyone: true, mode: 'read', requireAccount: true };
        upload = link({ pausedBecause: 'sharedWithAnyone' });
        await open();
        expect([viewing().val(), access().val()]).toEqual(['anyone', 'on']);
        expect(note()).toBe(say('library_upload_paused_link'));
        viewing().val('restricted').trigger('change');
        await settle();
        expect(puter.fs.unshare.mock.calls).toEqual([[{ paths: [FOLDER.path], recipient: { anyone: true }, mode: 'read' }]]);
        expect(upload).not.toBeNull();
        expect([viewing().val(), access().val()]).toEqual(['restricted', 'on']);

        view = { anyone: true, mode: 'read', requireAccount: true };
        await open();
        await choose('off');
        expect(puter.fs.unshare).toHaveBeenLastCalledWith({ uid: 'f1', recipient: { anyone: true }, mode: 'upload' });
        expect(view).not.toBeNull();
        expect([viewing().val(), access().val()]).toEqual(['anyone', 'off']);
        expect(status()).toBe(say('library_upload_turned_off'));
    });

    it('say why they are paused or full, and why there can be none', async () => {
        for ( const [pausedBecause, text] of [['publishedSite', 'site'], ['publicFolder', 'public'], ['sharedWithAnyone', 'link']] ) {
            upload = link({ pausedBecause });
            await open();
            expect(note()).toBe(say(`library_upload_paused_${text}`));
            expect($('.library-upload-link .share-modal-general-icon-open')).toHaveLength(0);
        }
        upload = link({ maxFiles: 2, received: { files: 2, bytes: 2 } });
        await open();
        expect(note()).toBe(say('library_upload_full_note'));

        // Through a link of the folder itself, or of one above it.
        upload = null;
        view = { anyone: true, mode: 'read', requireAccount: true, inheritedFrom: '/alice' };
        await open();
        expect(access().prop('disabled')).toBe(true);
        expect(note()).toBe(say('library_upload_blocked_note'));

        view = null;
        for ( const [path, blocked] of [['/alice/Public', true], ['/alice/Public/in', true], ['/alice/photos/Public', false]] ) {
            await open({ ...FOLDER, path });
            expect(access().prop('disabled')).toBe(blocked);
            expect(note()).toBe(say(blocked ? 'library_upload_blocked_public_note' : 'library_upload_off_note'));
        }
        // One made before the folder was moved there can still be ended.
        upload = link({ pausedBecause: 'publicFolder' });
        await open({ ...FOLDER, path: '/alice/Public/in' });
        expect(access().prop('disabled')).toBe(false);
    });

    it('say why they were refused, and keep what was filled in', async () => {
        const refusals = {
            folder_is_public: 'library_upload_error_public',
            too_many_upload_links: 'library_upload_error_too_many',
            team_feature_disabled: 'library_upload_error_team',
            subscription_required: 'share_link_requires_plan',
            cannot_share_item: 'library_upload_error_folder',
        };
        await open();
        await choose('on');
        fill('library_upload_title', 'Kept');
        for ( const [code, message] of Object.entries(refusals) ) {
            puter.fs.share.mockRejectedValueOnce({ code, message: 'in words for developers' });
            await submit();
            expect(status()).toBe(say(message));
        }
        expect(control('library_upload_title').value).toBe('Kept');
        expect($('.library-upload-link [inert]')).toHaveLength(0);
        await submit();
        expect(upload.title).toBe('Kept');
    });

    it('keep Done from closing the dialog while their form is open', async () => {
        const isDoneOff = () => $('.share-modal-done').prop('disabled');
        const isOpen = () => $('.share-modal-overlay').hasClass('share-modal-show');
        await open();
        expect(isDoneOff()).toBe(false);
        await choose('on');
        expect(isDoneOff()).toBe(true);
        $('.share-modal-overlay').trigger('mousedown').trigger('click');
        expect(isOpen()).toBe(true);
        await press('cancel');
        expect(isDoneOff()).toBe(false);

        await choose('on');
        puter.fs.share.mockRejectedValueOnce({ code: 'too_many_upload_links' });
        await submit();
        expect(isDoneOff()).toBe(true);
        await submit();
        expect(isDoneOff()).toBe(false);
        // Nothing was filled in here.
        await press('library_upload_new_address');
        expect(isDoneOff()).toBe(false);

        await press('cancel');
        await press('library_upload_change');
        $('.share-modal-close')[0].click();
        expect(isOpen()).toBe(false);
    });

    it('go by the folder, whatever it is called by now', async () => {
        const gone = { code: 'subject_does_not_exist', message: 'Subject does not exist' };
        // What the server has for the path is another folder's, or nothing.
        const byUid = answer => vi.fn(async (item) => {
            if ( item.uid !== 'f1' ) throw gone;
            return answer(item);
        });
        const { share, getShares, unshare } = puter.fs;
        upload = link();
        await open();
        Object.assign(puter.fs, { share: byUid(share), getShares: byUid(getShares), unshare: byUid(unshare) });
        await press('library_upload_new_address');
        $('.library-upload-link .share-modal-btn-danger')[0].click();
        await settle();
        expect(status()).toBe(say('library_upload_rotated'));
        await choose('off');
        expect(upload).toBeNull();
        expect([access().val(), status()]).toEqual(['off', say('library_upload_turned_off')]);
    });

    it('stay on when the server takes none of it back', async () => {
        upload = link();
        await open();
        puter.fs.unshare.mockResolvedValueOnce({ revoked: 0, failed: [{ code: 'subject_does_not_exist', message: 'Subject does not exist' }] });
        await choose('off');
        expect([access().val(), status()]).toEqual(['on', say('library_error_gone')]);
        expect($('.share-modal-status').hasClass('share-modal-status-error')).toBe(true);
    });

    it('say so when a change fails after the dialog was closed', async () => {
        const failLate = async (method, change) => {
            let fail;
            puter.fs[method].mockImplementationOnce(() => new Promise((_, reject) => {
                fail = reject;
            }));
            await open({ ...FOLDER, name: '<i>photos' });
            await change();
            $('.share-modal-close')[0].click();
            await settle();
            expect($('.dashboard-dialog')).toHaveLength(0);
            fail({ message: 'No answer' });
            await settle();
            expect($('.dashboard-dialog-title').text()).toBe(say('library_upload_heading'));
            expect($('.dashboard-dialog-message').text())
                .toBe(say('library_upload_late_problem', { name: '<i>photos', reason: 'No answer' }));
            $('.dashboard-dialog-btn-primary').trigger('click');
        };
        upload = link();
        await failLate('unshare', () => choose('off'));
        await failLate('share', async () => {
            await press('library_upload_new_address');
            $('.library-upload-link .share-modal-btn-danger')[0].click();
        });
        upload = null;
        await failLate('share', async () => {
            await choose('on');
            await submit();
        });
    });

    it('close their form on Escape, not the dialog', async () => {
        await open();
        await choose('on');
        control('library_upload_title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect($('.library-upload-link form')).toHaveLength(0);
        expect(access().val()).toBe('off');
        expect($('.share-modal-overlay')).toHaveLength(1);
        expect(document.activeElement).toBe(access()[0]);
    });
});

describe('UIShareModal general access', () => {
    const items = (count) => Array.from({ length: count }, (_, i) => ({ path: `/alice/f${i}.txt` }));

    it("doesn't call a selection too large to list restricted, and lets either choice apply", async () => {
        UIShareModal({ items: items(51) });
        await settle();

        expect($('.share-modal-link-access')[0].value).toBe('unchecked');
        expect($('.share-modal-general-note').html()).toBe(i18n('share_link_unchecked_note', { total: 51 }));
        expect(puter.fs.getShares).not.toHaveBeenCalled();

        $('.share-modal-link-access').val('restricted').trigger('change');
        await settle();
        expect(puter.fs.unshare).toHaveBeenCalledTimes(2);
        expect($('.share-modal-link-access').val()).toBe('restricted');
    });

    it('answers for ordinary shares as it does without the file library', async () => {
        const some = async ({ paths, mode }) => paths.slice(1).map(path => ({ path, holder: 'bob', mode }));
        puter.fs.getShares = vi.fn(async path => [{ holder: 'bob', mode: 'read', issuer: 'alice', path }]);
        puter.fs.share = vi.fn(some);
        UIShareModal({ items: items(3) });
        await settle();
        $('.share-modal-row-mode').val('write').trigger('change');
        await settle();
        expect($('.share-modal-status').text()).toBe(i18n('share_access_updated_items', { recipient: 'bob', count: 3 }));
        $('.share-modal-link-access').val('anyone').trigger('change');
        await settle();
        expect($('.share-modal-status').text()).toBe(i18n('share_link_on_read_items'));

        document.body.innerHTML = '';
        puter.fs.share.mockImplementationOnce(some).mockRejectedValueOnce({ code: 'too_many_requests', message: 'Too many requests' });
        UIShareModal({ items: items(60) });
        await settle();
        $('.share-modal-link-access').val('anyone').trigger('change');
        await settle();
        expect($('.share-modal-status').text()).toBe('Too many requests');
    });

    it('shows the error when closing the link is refused', async () => {
        puter.fs.getShares = vi.fn(async () => [{ holder: null, anyone: true, mode: 'read', issuer: 'alice' }]);
        puter.fs.unshare = unshareAnswering(allRefused);
        UIShareModal({ path: '/alice/a.txt' });
        await settle();
        expect($('.share-modal-link-access').val()).toBe('anyone');

        $('.share-modal-link-access').val('restricted').trigger('change');
        await settle();
        expect($('.share-modal-status').hasClass('share-modal-status-error')).toBe(true);
        expect($('.share-modal-status').text()).toBe('Held through a team');
        expect($('.share-modal-link-access').val()).toBe('anyone');
    });

    it('says how many items the link was closed on when some were refused', async () => {
        puter.fs.getShares = vi.fn(async () => [{ holder: null, anyone: true, mode: 'read', issuer: 'alice' }]);
        puter.fs.unshare = unshareAnswering((request) => refusing(
            request,
            (path) => path === '/alice/f1.txt',
            { code: 'forbidden', message: 'Not allowed' },
        ));
        UIShareModal({ items: items(3) });
        await settle();

        $('.share-modal-link-access').val('restricted').trigger('change');
        await settle();
        expect($('.share-modal-status').hasClass('share-modal-status-error')).toBe(true);
        expect($('.share-modal-status').text()).toBe(
            'Only people with access can open 2 of 3 items now. Not allowed',
        );
    });

    it('keeps the count on screen when a refused item no longer lists, closing the link', async () => {
        let gone = false;
        puter.fs.getShares = vi.fn(async (path) => {
            if ( gone && path === '/alice/f1.txt' ) throw { message: 'Subject does not exist' };
            return [{ holder: null, anyone: true, mode: 'read', issuer: 'alice' }];
        });
        puter.fs.unshare = unshareAnswering((request) => refusing(
            request,
            (path) => path === '/alice/f1.txt',
            { code: 'subject_does_not_exist', message: 'Subject does not exist' },
        ));
        UIShareModal({ items: items(3) });
        await settle();
        gone = true;

        $('.share-modal-link-access').val('restricted').trigger('change');
        await settle();
        expect($('.share-modal-status').text()).toBe(
            'Only people with access can open 2 of 3 items now. Subject does not exist',
        );
    });

    it('goes on past a run that was refused whole, and counts every refused item', async () => {
        const requests = [];
        // Runs of 50: the second is refused whole, the third loses one item.
        puter.fs.unshare = unshareAnswering((request) => {
            requests.push(request.items.length);
            const run = requests.length;
            return refusing(
                request,
                (path) => run === 2 || path === '/alice/f119.txt',
                { code: 'forbidden', message: 'Not allowed' },
            );
        });
        UIShareModal({ items: items(120) });
        await settle();

        $('.share-modal-link-access').val('restricted').trigger('change');
        await settle();
        expect(requests).toEqual([50, 50, 20]);
        expect($('.share-modal-status').hasClass('share-modal-status-error')).toBe(true);
        expect($('.share-modal-status').text()).toBe(
            'Only people with access can open 69 of 120 items now. Not allowed',
        );
        expect($('.share-modal-link-access')[0].value).toBe('mixed');
    });

    it('stops at a run the server turned away whole, and counts only what was closed before it', async () => {
        const requests = [];
        // Runs of 50: the second is rate limited, so the third is never sent.
        puter.fs.unshare = unshareAnswering((request, xhr) => {
            requests.push(request.items.length);
            if ( requests.length === 2 ) {
                xhr.status = 429;
                return { message: 'Too many requests', code: 'too_many_requests' };
            }
            return refusing(request, () => false);
        });
        UIShareModal({ items: items(120) });
        await settle();

        $('.share-modal-link-access').val('restricted').trigger('change');
        await settle();
        expect(requests).toEqual([50, 50]);
        expect($('.share-modal-status').hasClass('share-modal-status-error')).toBe(true);
        expect($('.share-modal-status').text()).toBe(
            'Only people with access can open 50 of 120 items now. Too many requests',
        );
        expect($('.share-modal-link-access')[0].value).toBe('mixed');
    });

    it('reports a failed request as it is, with no item counted as refused', async () => {
        const requests = [];
        puter.fs.unshare = unshareAnswering((request, xhr) => {
            requests.push(request.items.length);
            xhr.status = 429;
            return { message: 'Too many requests', code: 'too_many_requests' };
        });
        UIShareModal({ items: items(120) });
        await settle();

        $('.share-modal-link-access').val('restricted').trigger('change');
        await settle();
        expect(requests).toEqual([50]);
        expect($('.share-modal-status').text()).toBe('Too many requests');
        expect($('.share-modal-link-access')[0].value).toBe('unchecked');
    });

    it('shows a listed selection as the listings say', async () => {
        UIShareModal({ items: items(2) });
        await settle();
        expect($('.share-modal-link-access').val()).toBe('restricted');
        expect(puter.fs.getShares).toHaveBeenCalledTimes(2);
    });
});

describe('UIShareModal extending a grant', () => {
    const bob = (mode) => ({ holder: 'bob', mode, issuer: 'alice' });

    it('offers it on the items listed, not on one whose listing failed', async () => {
        puter.fs.getShares = vi.fn(async (target) => {
            if ( target === '/alice/b.txt' ) throw new Error('Network hiccup');
            return [bob('read')];
        });
        UIShareModal({ items: [{ path: '/alice/a.txt' }, { path: '/alice/b.txt' }] });
        await settle();
        expect($('.share-modal-row-mode').length).toBe(1);
        expect($('.share-modal-row-link').length).toBe(0);
    });

    it('offers it on the items bob is missing', async () => {
        puter.fs.getShares = vi.fn(async (target) => (target === '/alice/a.txt' ? [bob('read')] : []));
        UIShareModal({ items: [{ path: '/alice/a.txt' }, { path: '/alice/b.txt' }] });
        await settle();
        $('.share-modal-row-link').trigger('click');
        await settle();
        expect(puter.fs.share).toHaveBeenCalledWith({ paths: ['/alice/b.txt'], recipient: 'bob', mode: 'read' });
    });
});

describe('UIShareModal removing access', () => {
    it("doesn't look cancelled by an Escape while the removal is under way", async () => {
        puter.fs.getShares = vi.fn(async () => [{ holder: 'bob', mode: 'read', issuer: 'alice' }]);
        let finish;
        puter.fs.unshare = vi.fn(() => new Promise((resolve) => {
            finish = resolve;
        }));
        UIShareModal({ path: '/alice/a.txt' });
        await settle();

        $('.share-modal-row-mode').val('__remove').trigger('change');
        $('.share-modal-confirm-remove').trigger('click');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

        expect($('.share-modal-row-confirm').length).toBe(1);
        expect($('.share-modal-overlay').length).toBe(1);
        finish();
        await settle();
    });

    it('asks before removing, and removes nothing until confirmed', async () => {
        puter.fs.getShares = vi.fn(async () => [{ holder: 'bob', mode: 'read', issuer: 'alice' }]);
        UIShareModal({ path: '/alice/a.txt' });
        await settle();

        $('.share-modal-row-mode').val('__remove').trigger('change');
        expect(puter.fs.share).not.toHaveBeenCalled();
        expect(puter.fs.unshare).not.toHaveBeenCalled();
        expect($('.share-modal-row-confirm').length).toBe(1);

        $('.share-modal-confirm-cancel').trigger('click');
        expect($('.share-modal-row-confirm').length).toBe(0);
        expect($('.share-modal-row-mode').val()).toBe('read');

        $('.share-modal-row-mode').val('__remove').trigger('change');
        $('.share-modal-confirm-remove').trigger('click');
        await settle();
        expect(puter.fs.unshare).toHaveBeenCalledWith({ paths: ['/alice/a.txt'], recipient: 'bob' });
    });

    it('keeps the row and shows the error when the removal is refused', async () => {
        puter.fs.getShares = vi.fn(async () => [{ holder: 'bob', mode: 'read', issuer: 'alice' }]);
        puter.fs.unshare = unshareAnswering(allRefused);
        UIShareModal({ path: '/alice/a.txt' });
        await settle();

        $('.share-modal-row-mode').val('__remove').trigger('change');
        $('.share-modal-confirm-remove').trigger('click');
        await settle();
        expect($('.share-modal-status').hasClass('share-modal-status-error')).toBe(true);
        expect($('.share-modal-status').text()).toBe('Held through a team');
        expect($('.share-modal-row-mode').attr('data-key')).toBeTruthy();
        expect($('.share-modal-row-mode').val()).toBe('read');
    });

    it('says how many items a person was removed from when one was refused', async () => {
        puter.fs.getShares = vi.fn(async () => [{ holder: 'bob', mode: 'read', issuer: 'alice' }]);
        puter.fs.unshare = unshareAnswering((request) => refusing(
            request,
            (path) => path === '/alice/f2.txt',
            { code: 'forbidden', message: 'Not allowed' },
        ));
        UIShareModal({ items: [0, 1, 2].map((i) => ({ path: `/alice/f${i}.txt` })) });
        await settle();

        $('.share-modal-row-mode').val('__remove').trigger('change');
        $('.share-modal-confirm-remove').trigger('click');
        await settle();
        expect($('.share-modal-status').hasClass('share-modal-status-error')).toBe(true);
        expect($('.share-modal-status').text()).toBe('Removed bob from 2 of 3 items. Not allowed');
        expect($('.share-modal-row-mode').length).toBe(1);
    });

    it('keeps the count on screen when a refused item no longer lists', async () => {
        let removed = false;
        puter.fs.getShares = vi.fn(async (path) => {
            if ( removed && path === '/alice/f2.txt' ) throw { message: 'Subject does not exist' };
            return removed ? [] : [{ holder: 'bob', mode: 'read', issuer: 'alice' }];
        });
        const answering = unshareAnswering((request) => refusing(
            request,
            (path) => path === '/alice/f2.txt',
            { code: 'subject_does_not_exist', message: 'Subject does not exist' },
        ));
        puter.fs.unshare = async (...args) => {
            removed = true;
            return answering(...args);
        };
        UIShareModal({ items: [0, 1, 2].map((i) => ({ path: `/alice/f${i}.txt` })) });
        await settle();

        $('.share-modal-row-mode').val('__remove').trigger('change');
        $('.share-modal-confirm-remove').trigger('click');
        await settle();
        expect($('.share-modal-status').hasClass('share-modal-status-error')).toBe(true);
        expect($('.share-modal-status').text()).toBe(
            'Removed bob from 2 of 3 items. Subject does not exist',
        );
        expect($('.share-modal-row-mode').length).toBe(0);
    });

    it('offers cancelling an invitation from its menu', async () => {
        puter.fs.getShares = vi.fn(async () => [
            { holder: null, recipientEmail: 'carol@example.com', pending: true, mode: 'write', issuer: 'alice' },
        ]);
        UIShareModal({ path: '/alice/a.txt' });
        await settle();

        const $menu = $('.share-modal-row-mode');
        expect($menu.length).toBe(1);
        expect($menu.find('option[value="__remove"]').text()).toBe(i18n('share_cancel_invite'));
    });
});

describe('UIShareModal footer', () => {
    it('offers the link for one item even while it is restricted', async () => {
        UIShareModal({ path: '/alice/a.txt' });
        await settle();
        expect($('.share-modal-copy-link').prop('hidden')).toBe(false);
        expect($('.share-modal-link-access').val()).toBe('restricted');
    });

    it('has no link to copy for several items', async () => {
        UIShareModal({ items: [{ path: '/alice/a.txt' }, { path: '/alice/b.txt' }] });
        await settle();
        expect($('.share-modal-copy-link').length).toBe(0);
    });

    it('closes on Done', async () => {
        UIShareModal({ path: '/alice/a.txt' });
        await settle();
        $('.share-modal-done').trigger('click');
        expect($('.share-modal-overlay').hasClass('share-modal-show')).toBe(false);
    });
});

describe('UIShareModal adding people', () => {
    it('shows the level and Share only once someone is entered', async () => {
        UIShareModal({ path: '/alice/a.txt' });
        await settle();
        expect($('.share-modal-add-actions').prop('hidden')).toBe(true);

        picked.recipient = { value: 'bob', label: 'bob' };
        picked.onChange();
        expect($('.share-modal-add-actions').prop('hidden')).toBe(false);

        picked.recipient = null;
        picked.onChange();
        expect($('.share-modal-add-actions').prop('hidden')).toBe(true);
    });

    it('keeps Share down while a share is on its way, though the name is edited', async () => {
        let finish;
        puter.fs.share = vi.fn(() => new Promise((resolve) => {
            finish = resolve;
        }));
        UIShareModal({ path: '/alice/a.txt' });
        await settle();
        picked.recipient = { value: 'bob', label: 'bob' };
        picked.onChange();
        expect($('.share-modal-submit').prop('disabled')).toBe(false);

        $('.share-modal-add').trigger('submit');
        picked.recipient = { value: 'bobby', label: 'bobby' };
        picked.onChange();
        expect($('.share-modal-submit').prop('disabled')).toBe(true);
        $('.share-modal-add').trigger('submit');
        expect(puter.fs.share).toHaveBeenCalledTimes(1);

        finish([{ path: '/alice/a.txt' }]);
        await settle();
        expect($('.share-modal-submit').prop('disabled')).toBe(false);
    });

    it('says how many items were shared when a later run fails, and badges those rows', async () => {
        const selection = Array.from({ length: 60 }, (_, i) => ({ path: `/alice/f${i}.txt` }));
        document.body.insertAdjacentHTML('beforeend', selection
            .map(item => `<div class="item" data-path="${item.path}" data-is_shared="0"></div>`).join(''));
        let call = 0;
        puter.fs.share = vi.fn(async ({ paths }) => {
            if ( ++call === 2 ) throw { message: 'Daily share limit reached', code: 'share_daily_limit_reached' };
            return paths.map(p => ({ path: p }));
        });
        UIShareModal({ items: selection });
        await settle();
        picked.recipient = { value: 'bob', label: 'bob' };
        picked.onChange();

        $('.share-modal-add').trigger('submit');
        await settle();

        expect(puter.fs.share).toHaveBeenCalledTimes(2);
        const status = $('.share-modal-status').text();
        expect(status).toContain('Shared with bob on 50 of 60 items');
        expect(status).toContain('Daily share limit reached');
        expect($('.item[data-is_shared="1"]')).toHaveLength(50);
    });
});
