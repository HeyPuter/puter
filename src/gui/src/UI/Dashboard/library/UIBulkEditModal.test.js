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

globalThis.$ = jQuery;
globalThis.jQuery = jQuery;
globalThis.i18n = (key, vars) => (vars && ! Array.isArray(vars) ? `${key}(${Object.values(vars).join('|')})` : key);
window.CSS ??= {};
window.CSS.escape ??= value => value;
window.home_path = '/alice';
window.user = { username: 'alice' };
window.shared_path = 'puter://shared';

const { default: UIBulkEditModal } = await import('./UIBulkEditModal.js');

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const find = selector => document.querySelector(`.dashboard-dialog ${selector}`);
const button = text => [...document.querySelectorAll('.dashboard-dialog button')].find(node => node.textContent === text);
const pick = (select, value) => {
    select.value = value;
    select.dispatchEvent(new Event('change'));
};

beforeEach(() => {
    vi.stubGlobal('puter', { fs: {
        searchCounts: vi.fn(async ({ fields }) => (fields
            ? { fields: [{ name: fields[0], type: 'text', values: [] }] }
            : { fields: [{ name: 'tags', type: 'list', values: [{ value: 'boats', count: 2 }] }, { name: 'assetId', type: 'text', values: [{ value: 'A-1', count: 1 }] }, { name: 'plates', type: 'number' }] })),
        search: vi.fn(async () => ({ items: [] })),
        setMetadata: vi.fn(async ({ uids }) => uids.map(uid => ({ path: '/elsewhere', uid, values: {} }))),
    } });
});
afterEach(() => {
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
});

/** Counts that don't answer until told to; left hanging they would hold up the next ones. */
const holdCounts = () => {
    let answer;
    puter.fs.searchCounts.mockReturnValue(new Promise(resolve => {
        answer = () => resolve({ fields: [] });
    }));
    return answer;
};

describe('editing several items', () => {
    const items = ['a.jpg', 'b.jpg'].map(name => ({ uid: name, path: `/alice/Photos/${name}`, name, isDir: false }));
    const rows = () => [...document.querySelectorAll('.library-bulk-fields .library-field-form')];
    const nameBox = row => row.querySelector('input');
    const valueOf = row => row.querySelector('.library-field-control, .library-tag-box');
    const errors = row => [...row.querySelectorAll('.library-field-error')].map(node => node.textContent);
    /** Adds a row for the field someone types the name of. */
    const addField = (name) => {
        button('library_add_field').click();
        const row = rows().at(-1);
        nameBox(row).value = name;
        nameBox(row).dispatchEvent(new Event('input'));
        return row;
    };
    const apply = async () => {
        button('library_apply').click();
        await settle();
    };

    it('adds and removes tags, sets and clears fields, in one change', async () => {
        const onChanged = vi.fn();
        UIBulkEditModal({ items, onChanged });
        const [add, remove] = document.querySelectorAll('.library-bulk-tags input');
        add.value = 'pier';
        remove.value = 'boats';
        valueOf(addField('Department')).value = 'Harbour ';
        const cleared = addField('library_field_title');
        pick(cleared.querySelector('.library-bulk-action'), 'clear');
        expect(cleared.querySelector('.library-field-box').hidden).toBe(true);
        await apply();
        // By uid: other files may be at the paths by now.
        expect(puter.fs.setMetadata).toHaveBeenCalledWith({
            uids: ['a.jpg', 'b.jpg'],
            changes: {
                tags: { add: ['pier'], remove: ['boats'] },
                department: 'Harbour',
                title: null,
            },
        });
        expect(find('.dashboard-dialog-message').textContent).toBe('library_updated(2)');
        expect(onChanged).toHaveBeenCalledTimes(1);
    });

    it('goes by the items’ own fields and the standard ones without waiting for others', async () => {
        const answer = holdCounts();
        UIBulkEditModal({ items: [items[0], { ...items[1], values: { AssetID: 4 } }] });
        valueOf(addField('Asset ID')).value = '7';
        valueOf(addField('library_field_creator')).value = 'Ana';
        await apply();
        expect(puter.fs.setMetadata.mock.calls[0][0].changes).toEqual({ AssetID: 7, creator: 'Ana' });
        answer();
    });

    it('goes by the fields of files nearby, however long the library takes', async () => {
        vi.useFakeTimers();
        const answer = holdCounts();
        puter.fs.search.mockResolvedValue({ items: [{ customMetadata: { shelf_no: 3 } }] });
        UIBulkEditModal({ items });
        valueOf(addField('Shelf no')).value = '7';
        valueOf(addField('Crew')).value = 'Ana';
        button('library_apply').click();
        await vi.advanceTimersByTimeAsync(2900);
        expect(puter.fs.setMetadata).not.toHaveBeenCalled();
        // Once for all fields.
        await vi.advanceTimersByTimeAsync(200);
        vi.useRealTimers();
        expect(puter.fs.setMetadata.mock.calls[0][0].changes).toEqual({ shelf_no: 7, crew: 'Ana' });
        answer();
    });

    it('goes by a field in use that is written differently, with its type', async () => {
        UIBulkEditModal({ items });
        valueOf(addField('ASSET id')).value = '7';
        valueOf(addField('Plates')).value = '7';
        await apply();
        expect(puter.fs.setMetadata.mock.calls[0][0].changes).toEqual({ assetId: '7', plates: 7 });
    });

    it('suggests names, and the values of the one that was typed', async () => {
        UIBulkEditModal({ items });
        const row = addField('');
        const offered = async (input) => {
            input.blur();
            input.focus();
            await settle();
            return [...document.getElementById(input.getAttribute('list')).children].map(option => option.value);
        };
        const names = await offered(nameBox(row));
        expect(names).toContain('Asset ID');
        expect(names).toContain('library_field_creator');
        expect(names).not.toContain('library_field_tags');
        nameBox(row).value = 'Asset ID';
        nameBox(row).dispatchEvent(new Event('input'));
        expect(await offered(valueOf(row))).toEqual(['A-1']);
        expect(await offered(document.querySelector('.library-bulk-tags input'))).toEqual(['boats']);
    });

    it('points at what is missing or can’t be used, and sends nothing', async () => {
        UIBulkEditModal({ items });
        await apply();
        expect(find('.library-dialog-status').textContent).toBe('library_nothing_to_change');
        const first = addField('');
        await apply();
        expect(errors(first)).toEqual(['library_name_missing()', '']);
        expect(document.activeElement).toBe(nameBox(first));
        nameBox(first).value = 'Asset ID';
        await apply();
        expect(errors(first)).toEqual(['', 'library_value_missing']);
        expect(document.activeElement).toBe(valueOf(first));
        valueOf(first).value = 'A-2';

        const second = addField('asset id');
        valueOf(second).value = 'A-3';
        await apply();
        expect(errors(second)).toEqual(['library_field_listed(Asset ID)', '']);
        nameBox(second).value = 'library_field_tags';
        await apply();
        expect(errors(second)).toEqual(['library_field_tags_above', '']);
        expect(puter.fs.setMetadata).not.toHaveBeenCalled();

        [...second.querySelectorAll('button')].at(-1).click();
        expect(document.activeElement).toBe(button('library_add_field'));
        await apply();
        expect(puter.fs.setMetadata.mock.calls[0][0].changes).toEqual({ assetId: 'A-2' });
    });

    it('takes a picked tag as one, and says when a typed one is too long', async () => {
        puter.fs.searchCounts.mockResolvedValue({ fields: [{ name: 'tags', type: 'list', values: [{ value: 'Paris, TX', count: 2 }] }] });
        UIBulkEditModal({ items });
        const [add, remove] = document.querySelectorAll('.library-bulk-tags input');
        const chips = () => [...document.querySelectorAll('.library-bulk-tags .library-tag-text')].map(node => node.textContent);
        remove.focus();
        await settle();
        remove.value = 'Paris, TX';
        remove.dispatchEvent(new Event('input'));
        expect(chips()).toEqual(['Paris, TX']);
        add.value = 'pier, dusk';
        add.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste' }));
        expect(chips()).toEqual(['pier', 'dusk', 'Paris, TX']);

        const long = 'x'.repeat(129);
        add.focus();
        add.value = long;
        remove.focus();
        const error = document.getElementById(add.getAttribute('aria-describedby'));
        expect([error.textContent, add.value, add.getAttribute('aria-invalid')]).toEqual(['library_tag_long(128)', long, 'true']);
        await apply();
        expect(document.activeElement).toBe(add);
        expect(puter.fs.setMetadata).not.toHaveBeenCalled();
        add.value = 'x'.repeat(128);
        add.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward' }));
        expect(error.textContent).toBe('');
        await apply();
        expect(puter.fs.setMetadata.mock.calls[0][0].changes).toEqual({ tags: { add: ['pier', 'dusk', 'x'.repeat(128)], remove: ['Paris, TX'] } });
    });

    it('changes folders too, saying what that does', async () => {
        UIBulkEditModal({ items: [...items, { uid: 'sub', path: '/alice/Photos/Sub', name: 'Sub', isDir: true }] });
        expect(find('.dashboard-form-hint').textContent).toBe('library_folder_details_hint');
        find('.library-bulk-tags input').value = 'pier';
        await apply();
        expect(puter.fs.setMetadata.mock.calls[0][0].uids).toEqual(['a.jpg', 'b.jpg', 'sub']);
    });

    it('says which did not change, and why', async () => {
        puter.fs.setMetadata.mockResolvedValue([
            { path: items[0].path, uid: 'a.jpg', values: {} },
            { uid: 'b.jpg', error: { message: '<b>No access</b>' } },
            // Its owner doesn't have details.
            { uid: 'c.jpg', error: { code: 'not_enabled', message: 'Not found' } },
        ]);
        UIBulkEditModal({ items: [...items, { ...items[0], uid: 'c.jpg', name: 'c.jpg' }] });
        find('.library-bulk-tags input').value = 'pier';
        await apply();
        expect(find('.dashboard-dialog-message').textContent).toBe('library_updated_some(1|3)');
        expect(find('.library-failures').textContent).toBe('b.jpg<b>No access</b>c.jpglibrary_error_no_details');
        expect(document.activeElement).toBe(button('done'));
    });

    it('doesn’t say that items got no change when there was no answer, and has them looked up again', async () => {
        const onChanged = vi.fn();
        puter.fs.setMetadata.mockRejectedValue({ message: 'Network request failed.', code: 'network_error' });
        const home = { uid: 'home', path: '/alice/a.jpg', name: 'a.jpg', isDir: false };
        UIBulkEditModal({ items: [...items, home], onChanged });
        find('.library-bulk-tags input').value = 'pier';
        await apply();
        expect(find('.dashboard-dialog-message')).toBeNull();
        expect([...document.querySelectorAll('.library-failures-heading')].map(node => node.textContent)).toEqual(['library_maybe_changed']);
        // The folder tells apart the ones with the same name.
        expect([...document.querySelectorAll('.library-failures li')].map(node => node.textContent)).toEqual(['a.jpg Photos', 'b.jpg', 'a.jpg home']);
        expect(onChanged).toHaveBeenCalledTimes(1);
    });

    describe('from Apply until that is over', () => {
        const isOff = node => node.disabled || node.closest('[inert]') !== null;
        const controls = () => [...document.querySelectorAll('.library-dialog-body :is(input, select, textarea, button)')];

        it('takes no other changes, and can be cancelled while nothing was sent', async () => {
            const answer = holdCounts();
            let finish;
            puter.fs.setMetadata.mockReturnValue(new Promise(resolve => {
                finish = () => resolve(items.map(({ uid }) => ({ uid, values: {} })));
            }));
            UIBulkEditModal({ items });
            find('.library-bulk-tags input').value = 'pier';
            valueOf(addField('Department')).value = 'Sales';
            expect(controls().some(isOff)).toBe(false);
            await apply();
            expect(controls().length).toBeGreaterThan(6);
            expect(controls().every(isOff)).toBe(true);
            expect([isOff(button('library_apply')), isOff(button('cancel'))]).toEqual([true, false]);
            answer();
            await settle();
            expect(puter.fs.setMetadata.mock.calls[0][0].changes).toEqual({ tags: { add: ['pier'], remove: [] }, department: 'Sales' });
            expect(controls().every(isOff)).toBe(true);
            expect([isOff(button('library_apply')), isOff(button('cancel'))]).toEqual([true, true]);
            finish();
            await settle();
            expect(find('.dashboard-dialog-message').textContent).toBe('library_updated(2)');
        });

        it('takes them again when something was missing', async () => {
            const answer = holdCounts();
            UIBulkEditModal({ items });
            const row = addField('Department');
            await apply();
            expect(isOff(nameBox(row))).toBe(true);
            answer();
            await settle();
            expect(errors(row)).toEqual(['', 'library_value_missing']);
            expect(document.activeElement).toBe(valueOf(row));
            expect([...controls(), button('library_apply')].some(isOff)).toBe(false);
        });
    });

    it.each([
        ['Cancel', () => button('cancel').click()],
        ['the close button', () => find('.dashboard-dialog-close').click()],
        ['Escape', () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))],
        ['the caller', modal => modal.close()],
    ])('sends nothing once closed by %s while Apply still waits', async (_name, close) => {
        const answer = holdCounts();
        const modal = UIBulkEditModal({ items });
        valueOf(addField('Department')).value = 'Harbour';
        await apply();
        expect(button('cancel').disabled).toBe(false);
        close(modal);
        answer();
        await settle();
        expect(puter.fs.setMetadata).not.toHaveBeenCalled();
    });

    it('can’t be dismissed halfway', async () => {
        let finish;
        puter.fs.setMetadata.mockReturnValue(new Promise(resolve => {
            finish = resolve;
        }));
        UIBulkEditModal({ items });
        find('.library-bulk-tags input').value = 'pier';
        await apply();
        find('.dashboard-dialog-close').click();
        // A dialog that closes is gone a little later.
        await new Promise(resolve => setTimeout(resolve, 250));
        expect(document.querySelector('.dashboard-dialog-overlay')).not.toBeNull();
        expect(find('.dashboard-dialog-message')).toBeNull();
        finish(items.map(({ uid }) => ({ uid, values: {} })));
        await settle();
        expect(find('.dashboard-dialog-message').textContent).toBe('library_updated(2)');
    });
});
