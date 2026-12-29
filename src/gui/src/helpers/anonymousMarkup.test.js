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

import { describe, expect, it } from 'vitest';
import { bootShowsDesktopUi, removeAnonymousMarkup } from './anonymousMarkup.js';

const shows = (query, { action, signedIn = false, savedAccounts = 0 } = {}) =>
    bootShowsDesktopUi({ action, params: new URLSearchParams(query), signedIn, savedAccounts });

describe('bootShowsDesktopUi', () => {
    it('leaves the markup for a plain signed-out visit', () => {
        expect(shows('')).toBe(false);
    });

    it('leaves the markup for marketing parameters', () => {
        expect(shows('?ref=newsletter&utm_source=x')).toBe(false);
    });

    it('yields to an action', () => {
        expect(shows('?action=login', { action: 'login' })).toBe(true);
        expect(shows('', { action: 'set-new-password' })).toBe(true);
    });

    it('yields to an error the visitor was sent with', () => {
        expect(shows('?error=1&message=Link%20expired')).toBe(true);
        expect(shows('?auth_error=sso_failed')).toBe(true);
    });

    it('yields to the account picker of a signed-out browser with saved accounts', () => {
        expect(shows('', { savedAccounts: 2 })).toBe(true);
    });

    it('leaves saved accounts to the session gate once signed in', () => {
        expect(shows('', { signedIn: true, savedAccounts: 1 })).toBe(false);
    });
});

describe('removeAnonymousMarkup', () => {
    it('removes every anonymous node and nothing else', () => {
        document.body.innerHTML = `
            <div class="hide-if-logged-in" id="landing"></div>
            <div id="desktop"><span class="hide-if-logged-in"></span></div>`;
        removeAnonymousMarkup();
        expect(document.querySelectorAll('.hide-if-logged-in')).toHaveLength(0);
        expect(document.getElementById('desktop')).not.toBeNull();
    });
});
