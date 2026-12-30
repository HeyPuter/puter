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
import { afterEach, describe, expect, it, vi } from 'vitest';
import jQuery from '../../lib/jquery-3.6.1/jquery-3.6.1.min.js';

vi.mock('../../helpers/itemIcon.js', () => ({ default: vi.fn(async () => ({ image: 'icon.svg' })) }));

globalThis.$ = jQuery;
globalThis.jQuery = jQuery;
globalThis.i18n = (key) => key;
globalThis.html_encode = (value) => String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
window.html_encode = globalThis.html_encode;
window.requestAnimationFrame = (fn) => setTimeout(fn, 0);

const { default: UIItemPropertiesModal } = await import('./UIItemPropertiesModal.js');
const { invalidate_shared_roots } = await import('../../helpers/sharedAccess.js');

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => {
    document.body.innerHTML = '';
    delete globalThis.puter;
});

describe('UIItemPropertiesModal', () => {
    it('leaves a folder whose website is disassociated publishable again', async () => {
        const fsentry = { uid: 'u1', name: 'site', path: '/alice/site', is_dir: true, has_website: true };
        const $row = $('<div class="item" data-uid="u1" data-has_website="1"><img class="item-has-website-badge"></div>')
            .data('fsentry', fsentry).appendTo('body');
        window.extractSubdomain = () => 'mysite';
        window.update_sites_cache = vi.fn();
        globalThis.puter = {
            fs: { stat: vi.fn(({ success }) => {
                success({ ...fsentry, id: 'u1', modified: 1700000000, created: 1700000000, subdomains: [{ uuid: 's1', address: 'https://mysite.puter.site' }] });
                return Promise.resolve();
            }) },
            hosting: { update: vi.fn(async () => ({})) },
            fsCacheKey: (kind, path) => `${kind}:${path}`,
            _cache: { del: vi.fn() },
        };

        UIItemPropertiesModal({ name: 'site', path: '/alice/site', uid: 'u1' });
        await tick();
        $('.item-props-disassociate').trigger('click');
        await tick();

        expect(puter.hosting.update).toHaveBeenCalledWith('mysite', null);
        expect($row.attr('data-has_website')).toBe('0');
        expect(fsentry.has_website).toBe(false);
        expect(window.update_sites_cache).toHaveBeenCalled();
        expect(puter._cache.del).toHaveBeenCalledWith('readdir:/alice');
    });

    it('takes the site address off rows inside the folder, keeping one another site serves', async () => {
        const fsentry = { uid: 'u1', name: 'site', path: '/alice/site', is_dir: true, has_website: true };
        $('<div class="item" data-uid="u1" data-has_website="1"><img class="item-has-website-badge"></div>')
            .data('fsentry', fsentry).appendTo('body');
        const child = (path, url) => $(`<div class="item" data-path="${path}" data-website_url="${url}"><img class="item-has-website-url-badge" style="display:block"></div>`).appendTo('body');
        const $inside = child('/alice/site/a.txt', 'https://mysite.puter.site/a.txt');
        const $nested = child('/alice/site/docs/b.txt', 'https://docs.puter.site/b.txt');
        const site = (subdomain, path) => ({ subdomain, root_dir: { path, subdomains: [{ subdomain, address: `https://${subdomain}.puter.site` }] } });
        window.sites = [site('mysite', '/alice/site'), site('docs', '/alice/site/docs')];
        window.determine_website_url = (path) => {
            const match = window.sites.find((s) => path.startsWith(`${s.root_dir.path}/`));
            return match ? `https://${match.subdomain}.puter.site${path.slice(match.root_dir.path.length)}` : null;
        };
        window.extractSubdomain = () => 'mysite';
        window.update_sites_cache = vi.fn();
        globalThis.puter = {
            fs: { stat: vi.fn(({ success }) => {
                success({ ...fsentry, id: 'u1', modified: 1700000000, created: 1700000000, subdomains: [{ uuid: 's1', address: 'https://mysite.puter.site' }] });
                return Promise.resolve();
            }) },
            hosting: { update: vi.fn(async () => ({})) },
            fsCacheKey: (kind, path) => `${kind}:${path}`,
            _cache: { del: vi.fn() },
        };

        UIItemPropertiesModal({ name: 'site', path: '/alice/site', uid: 'u1' });
        await tick();
        $('.item-props-disassociate').trigger('click');
        await tick();

        expect($inside.attr('data-website_url')).toBe('');
        expect($inside.find('.item-has-website-url-badge').css('display')).toBe('none');
        expect($nested.attr('data-website_url')).toBe('https://docs.puter.site/b.txt');
        expect($nested.find('.item-has-website-url-badge').css('display')).toBe('block');
    });

    describe('for a file', () => {
        const open = async ({ library, path = '/alice/a.txt', statPath = path, shared = [], isDir = false, metadata, ...opts } = {}) => {
            window.gui_params = { file_library: { metadata: false, versions: false, publicLinks: false, ...library } };
            window.user = { username: 'alice' };
            window.trash_path = '/alice/Trash';
            window.byte_format = bytes => `${bytes} B`;
            const fsentry = { uid: 'f1', id: 'f1', name: 'a.txt', path: statPath, is_dir: isDir, type: 'text/plain', size: 1, modified: 1700000000, created: 1700000000, versions: [{ id: 'old-style', timestamp: 1700000000 }], metadata };
            globalThis.puter = { fs: {
                stat: vi.fn(({ success }) => {
                    success(fsentry);
                    return Promise.resolve(fsentry);
                }),
                getMetadata: vi.fn(async () => ({ values: { title: 'Pier' }, embedded: [] })),
                listVersions: vi.fn(async () => ({ items: [{ id: 'v1', modified: 1700000000, size: 1, isCurrent: true, user: null, archived: false }, { id: 'v0', modified: 1690000000, size: 7, isCurrent: false, user: null, archived: false }] })),
                listShared: vi.fn(async () => ({ items: shared })),
            } };
            invalidate_shared_roots();
            UIItemPropertiesModal({ name: 'a.txt', path, uid: 'f1', ...opts });
            for ( let i = 0; i < 5; i++ ) await tick();
        };
        const tabs = () => $('.item-props-tab').map((_, tab) => tab.dataset.tab).get();

        it('is as before with the file library off', async () => {
            await open();
            expect(tabs()).toEqual(['general', 'versions']);
            expect($('.item-props-version-id').text()).toBe('old-style');
            expect(puter.fs.getMetadata).not.toHaveBeenCalled();
            expect(puter.fs.listVersions).not.toHaveBeenCalled();
        });

        it('says which upload link a file came through, where there are any', async () => {
            const added = () => $('[data-row="uploadLink"] .item-props-value').text();
            const through = title => JSON.stringify({ 'puter:uploadLink': { uid: 'l1', title, receivedAt: '2031-05-04T12:00:00.000Z' } });
            await open({ library: { uploadLinks: true }, metadata: through('<b>Saturday</b>') });
            expect(added()).toBe('<b>Saturday</b>');
            expect(puter.fs.stat).toHaveBeenCalledTimes(1);
            expect(puter.fs.getMetadata).not.toHaveBeenCalled();
            document.body.innerHTML = '';
            await open({ library: { uploadLinks: true }, metadata: through(null) });
            expect(added()).toBe('library_added_through_link');
            document.body.innerHTML = '';
            await open({ metadata: through('Saturday') });
            expect($('[data-row="uploadLink"]')).toHaveLength(0);
        });

        it('loads details and versions as their tabs are opened', async () => {
            await open({ library: { metadata: true, versions: true } });
            expect(tabs()).toEqual(['general', 'details', 'versions']);
            expect(puter.fs.getMetadata).not.toHaveBeenCalled();
            $('[data-tab="details"].item-props-tab').trigger('click');
            await tick();
            expect($('[data-field="title"] input').val()).toBe('Pier');
            $('[data-tab="versions"].item-props-tab').trigger('click');
            await tick();
            expect($('.library-version').first().attr('data-version')).toBe('v1');
            expect($('.item-props-version-id')).toHaveLength(0);
        });

        it('can open on the details', async () => {
            await open({ library: { metadata: true }, tab: 'details' });
            expect($('.item-props-tab-active').attr('data-tab')).toBe('details');
            expect($('[data-field="title"] input').val()).toBe('Pier');
        });

        it('has details for a folder, but no versions', async () => {
            await open({ library: { metadata: true, versions: true }, isDir: true, tab: 'details' });
            expect(tabs()).toEqual(['general', 'details']);
            expect($('.item-props-tab-active').attr('data-tab')).toBe('details');
            expect($('[data-field="title"] input').val()).toBe('Pier');
            expect($('.library-read-photos')).toHaveLength(1);
            expect(puter.fs.listVersions).not.toHaveBeenCalled();
        });

        it('is as before for a folder with the file library off', async () => {
            await open({ isDir: true });
            expect(tabs()).toEqual(['general']);
            expect($('.item-props-tab-active').attr('data-tab')).toBe('general');
        });

        it('shows the size of the version that was restored', async () => {
            await open({ library: { versions: true }, tab: 'versions' });
            puter.fs.listVersions.mockResolvedValue({ items: [] });
            puter.fs.restoreVersion = vi.fn(async () => ({ uid: 'f1', path: '/alice/a.txt', size: 7, modified: 1700000100 }));
            $('.library-version button').filter((_, button) => button.textContent === 'restore').trigger('click');
            await tick();
            $('.dashboard-dialog-btn-primary').trigger('click');
            for ( let i = 0; i < 5; i++ ) await tick();
            expect(puter.fs.restoreVersion).toHaveBeenCalled();
            expect($('[data-row="size"] .item-props-value').text()).toBe('7 B');
        });

        it('has versions for someone who can edit the shared folder it is in', async () => {
            await open({
                library: { metadata: true, versions: true },
                path: '/bob/root-uid/Photos/a.txt',
                statPath: '/bob/f1/a.txt',
                shared: [{ path: '/bob/root-uid/Photos', name: 'Photos', mode: 'write' }],
                tab: 'versions',
            });
            expect($('.item-props-tab-active').attr('data-tab')).toBe('versions');
            expect(puter.fs.listVersions).toHaveBeenCalled();
        });

        it('keeps versions from someone who can’t change it', async () => {
            await open({ library: { metadata: true, versions: true }, path: '/bob/Photos/a.txt', tab: 'versions' });
            expect(tabs()).toEqual(['general', 'details']);
            expect($('.item-props-tab-active').attr('data-tab')).toBe('general');
            expect(puter.fs.listVersions).not.toHaveBeenCalled();
            $('[data-tab="details"].item-props-tab').trigger('click');
            await tick();
            expect($('[data-field="title"] input')).toHaveLength(0);
            expect($('[data-field="title"]').text()).toContain('Pier');
        });
    });
});
