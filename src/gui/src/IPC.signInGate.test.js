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

const { stub, signup, uiWindow, fontPicker } = vi.hoisted(() => ({
    stub: () => ({ default: () => {} }),
    signup: vi.fn(),
    uiWindow: vi.fn(),
    fontPicker: vi.fn(),
}));
vi.mock('./helpers/download.js', stub);
vi.mock('./helpers/itemIcon.js', stub);
vi.mock('./helpers/socialLink.js', stub);
vi.mock('./helpers/updateMousePosition.js', stub);
vi.mock('./UI/UIAlert.js', stub);
vi.mock('./UI/UIContextMenu.js', stub);
vi.mock('./UI/UIItem.js', stub);
vi.mock('./UI/UIPopover.js', stub);
vi.mock('./UI/UIPrompt.js', stub);
vi.mock('./UI/UIWindow.js', () => ({ default: uiWindow }));
vi.mock('./UI/UIWindowAppFeedback.js', stub);
vi.mock('./UI/UIWindowEmailConfirmationRequired.js', stub);
vi.mock('./UI/UIWindowFontPicker.js', () => ({ default: fontPicker }));
vi.mock('./UI/UIPermissionDialog.js', stub);
vi.mock('./UI/UIEnablePushDialog.js', stub);
vi.mock('./UI/UIWindowSaveAccount.js', stub);
vi.mock('./UI/Auth/UIAuthSignup.js', () => ({ default: signup }));
vi.mock('./UI/UINotification.js', stub);
vi.mock('./helpers/godmodeTokens.js', () => ({ renewGodmodeToken: vi.fn() }));
vi.mock('./helpers/watchItems.js', () => ({ addItemWatcher: vi.fn() }));
vi.mock('./helpers/verification_gates.js', () => ({
    openVerificationGateWindow: vi.fn(),
}));

let iframe;
let posted;

beforeAll(async () => {
    window.when_puter_happens = [];
    window.appCallbackFunctions = {};
    await import('./IPC.js');
    globalThis.puter = { services: undefined, util: { rpc: { send: vi.fn() } } };
    for (const fn of window.when_puter_happens) await fn();
});

beforeEach(() => {
    document.body.innerHTML = '';
    const win = document.createElement('div');
    win.setAttribute('data-app_uuid', 'app-1');
    win.innerHTML = '<div class="window-disable-mask"></div>';
    iframe = document.createElement('iframe');
    iframe.setAttribute('data-app', 'notes');
    win.append(iframe);
    document.body.append(win);
    posted = vi.spyOn(iframe.contentWindow, 'postMessage').mockImplementation(() => {});
    window.app_instance_ids = new Set(['inst-1']);
    window.iframe_for_app_instance = (id) => (id === 'inst-1' ? iframe : null);
    window.window_for_app_instance = () => win;
    window.user = { username: 'alice' };
    window.ipc_handlers = {};
    // No stored session, and the user closes the sign-up window.
    window.is_auth = () => false;
    signup.mockReset().mockResolvedValue(false);
    uiWindow.mockReset();
    fontPicker.mockReset();
});

const request = (data) =>
    window.dispatchEvent(
        new MessageEvent('message', {
            data: { appInstanceID: 'inst-1', env: 'app', uuid: 'cb-1', ...data },
            source: iframe.contentWindow,
            origin: 'https://app.example',
        }),
    );

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('a picker whose sign-up prompt is dismissed', () => {
    it.each([
        ['showOpenFilePicker', {}, { msg: 'fileOpenCancelled' }],
        ['showDirectoryPicker', {}, { msg: 'directoryOpenCancelled' }],
        ['showSaveFilePicker', { content: 'x', suggestedName: 'a.txt' }, { msg: 'fileSaveCancelled' }],
        ['showFontPicker', {}, { msg: 'fontPicked', font: false }],
        ['showColorPicker', {}, { msg: 'colorPicked', color: null }],
    ])('answers %s with its cancel reply', async (msg, data, reply) => {
        request({ msg, ...data });
        await settle();

        expect(signup).toHaveBeenCalledWith({ referrer: 'notes' });
        expect(posted.mock.calls).toEqual([[{ ...reply, original_msg_id: 'cb-1' }, '*']]);
        expect(uiWindow).not.toHaveBeenCalled();
        expect(fontPicker).not.toHaveBeenCalled();
    });
});
