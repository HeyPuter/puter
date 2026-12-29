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
import { resetAuthGlobals, screen, tick } from './authTestSetup.js';

const { activeAuthFlow } = await import('./authFlow.js');
const { INPUT_PROTECTION_MS } = await import('../UIPermissionDialog.js');
const { default: UIAuthConfirmOpener } = await import('./UIAuthConfirmOpener.js');

const button = (name) => screen().find(`.auth-confirm-opener-${name}`);
const ready = () => vi.waitFor(() => expect(button('continue').prop('disabled')).toBe(false), {
    timeout: INPUT_PROTECTION_MS * 4,
});

beforeEach(() => {
    resetAuthGlobals();
    // jsdom reports the document unfocused.
    document.hasFocus = () => true;
    window.embedded_in_popup = true;
    window.openerOrigin = 'https://notes.example:8443';
});
afterEach(() => activeAuthFlow()?.finish(false));

describe('confirming the site a popup signs in to', () => {
    it('names the site by its host', () => {
        UIAuthConfirmOpener();
        expect(screen().find('.auth-title').text()).toBe('confirm_opener_title:notes.example:8443');
        expect(screen().find('.auth-confirm-opener-text').get().map((el) => el.textContent)).toEqual([
            'confirm_opener_access:notes.example:8443',
            'confirm_opener_warning:notes.example:8443',
        ]);
    });

    it('takes Continue only once the window has been in view for a moment', async () => {
        const answered = vi.fn();
        const result = UIAuthConfirmOpener();
        result.then(answered);
        button('continue').get(0).click();
        await tick();
        expect(answered).not.toHaveBeenCalled();

        await ready();
        button('continue').get(0).click();
        expect(await result).toBe(true);
    });

    it('is refused by Cancel', async () => {
        const result = UIAuthConfirmOpener();
        button('cancel').trigger('click');
        expect(await result).toBe(false);
    });

    it('leaves Continue unfocused, and ignores Escape', async () => {
        const answered = vi.fn();
        UIAuthConfirmOpener().then(answered);
        await ready();
        expect(document.activeElement).not.toBe(button('continue').get(0));
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await tick();
        expect(answered).not.toHaveBeenCalled();
        expect(button('continue')).toHaveLength(1);
    });
});
