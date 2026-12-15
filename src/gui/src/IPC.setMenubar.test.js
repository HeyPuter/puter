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
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import jQuery from './lib/jquery-3.6.1/jquery-3.6.1.min.js';

globalThis.def = globalThis.def ?? ((cls) => cls);
globalThis.use = globalThis.use ?? (() => ({}));
globalThis.$ = globalThis.jQuery = jQuery;
globalThis.i18n = (key) => key;
globalThis.html_encode = (s) => jQuery('<div>').text(s ?? '').html();

const { stub } = vi.hoisted(() => ({ stub: () => ({ default: () => {} }) }));
vi.mock('./helpers/download.js', stub);
vi.mock('./helpers/itemIcon.js', stub);
vi.mock('./helpers/socialLink.js', stub);
vi.mock('./helpers/updateMousePosition.js', stub);
vi.mock('./UI/UIAlert.js', stub);
vi.mock('./UI/UIContextMenu.js', stub);
vi.mock('./UI/UIItem.js', stub);
vi.mock('./UI/UIPopover.js', stub);
vi.mock('./UI/UIPrompt.js', stub);
vi.mock('./UI/UIWindow.js', stub);
vi.mock('./UI/UIWindowAppFeedback.js', stub);
vi.mock('./UI/UIWindowEmailConfirmationRequired.js', stub);
vi.mock('./UI/UIWindowFontPicker.js', stub);
vi.mock('./UI/UIPermissionDialog.js', stub);
vi.mock('./UI/UIEnablePushDialog.js', stub);
vi.mock('./UI/UIWindowSaveAccount.js', stub);
vi.mock('./UI/Auth/UIAuthSignup.js', stub);
vi.mock('./UI/UINotification.js', stub);
vi.mock('./helpers/godmodeTokens.js', () => ({ renewGodmodeToken: vi.fn() }));
vi.mock('./helpers/watchItems.js', () => ({ addItemWatcher: vi.fn() }));
vi.mock('./helpers/verification_gates.js', () => ({
    openVerificationGateWindow: vi.fn(),
}));

let win;
let iframe;

beforeAll(async () => {
    window.when_puter_happens = [];
    window.appCallbackFunctions = {};
    globalThis.set_menu_item_prop = (items, item_id, prop, val) => {
        for ( const item of items ) {
            if ( item.id === item_id ) {
                item[prop] = val;
                return;
            }
            if ( item.items ) globalThis.set_menu_item_prop(item.items, item_id, prop, val);
        }
    };
    await import('./IPC.js');
    // The app's menu actions arrive as functions already.
    globalThis.puter = {
        services: undefined,
        util: { rpc: { send: vi.fn(), getHydrator: () => ({ hydrate: (v) => v }) } },
    };
    for (const fn of window.when_puter_happens) await fn();
});

beforeEach(() => {
    document.body.innerHTML = '';
    win = document.createElement('div');
    win.innerHTML = '<div class="window-menubar"></div>';
    iframe = document.createElement('iframe');
    win.append(iframe);
    document.body.append(win);
    window.menubars = [];
    window.app_instance_ids = new Set(['inst-1']);
    window.iframe_for_app_instance = (id) => (id === 'inst-1' ? iframe : null);
    window.window_for_app_instance = () => win;
    window.is_auth = () => true;
    window.ipc_handlers = {};
});

const post = (data) =>
    window.dispatchEvent(
        new MessageEvent('message', {
            data: { appInstanceID: 'inst-1', env: 'app', ...data },
            source: iframe.contentWindow,
            origin: 'https://app.example',
        }),
    );

const settle = () => new Promise((r) => setTimeout(r, 20));

const setMenubar = async (items) => {
    post({ msg: 'setMenubar', value: { items } });
    await settle();
};

const menubar = () => win.querySelector('.window-menubar');
const labels = () => [...menubar().querySelectorAll('.window-menubar-item')].map((el) => el.textContent);

describe('setMenubar', () => {
    it('shows the items from the latest call', async () => {
        const fileAction = vi.fn();
        const editAction = vi.fn();
        await setMenubar([{ label: 'File', action: fileAction }]);
        await setMenubar([{ label: 'Edit', action: editAction }, { label: 'View', items: [] }]);

        expect(labels()).toEqual(['Edit', 'View']);
        menubar().querySelector('.window-menubar-item').click();
        expect(editAction).toHaveBeenCalledTimes(1);
        expect(fileAction).not.toHaveBeenCalled();
    });

    it('keeps the latest items for disableMenuItem and the other item calls', async () => {
        await setMenubar([{ label: 'File', items: [] }]);
        await setMenubar([{ label: 'Edit', items: [{ id: 'undo', label: 'Undo' }] }]);

        expect(window.menubars['inst-1'].map((item) => item.label)).toEqual(['Edit']);
    });

    it('updates menu item properties from desktop item calls', async () => {
        await setMenubar([{ label: 'Edit', items: [{ id: 'undo', label: 'Undo' }] }]);

        post({ msg: 'setMenuItemIcon', value: { id: 'undo', icon: 'data:image/png;base64,AA' } });
        post({ msg: 'setMenuItemIconActive', value: { id: 'undo', icon_active: 'data:image/png;base64,BB' } });
        post({ msg: 'setMenuItemChecked', value: { id: 'undo', checked: true } });
        post({ msg: 'disableMenuItem', value: { id: 'undo' } });
        await settle();

        const undo = window.menubars['inst-1'][0].items[0];
        expect(undo.icon).toBe('data:image/png;base64,AA');
        expect(undo.icon_active).toBe('data:image/png;base64,BB');
        expect(undo.checked).toBe(true);
        expect(undo.disabled).toBe(true);

        post({ msg: 'enableMenuItem', value: { id: 'undo' } });
        await settle();
        expect(undo.disabled).toBe(false);
    });

    it('blocks the browser context menu with one handler however often it is set', async () => {
        await setMenubar([{ label: 'File', items: [] }]);
        await setMenubar([{ label: 'Edit', items: [] }]);
        await setMenubar([{ label: 'View', items: [] }]);

        expect($._data(menubar(), 'events').contextmenu).toHaveLength(1);
        const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        menubar().dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
    });
});
