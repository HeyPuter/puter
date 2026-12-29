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

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jQuery from '../lib/jquery-3.6.1/jquery-3.6.1.min.js';

vi.mock('./UIWindow.js', () => ({
    default: vi.fn(async (opts) => {
        const el = document.createElement('div');
        el.className = `window ${opts.window_class}`;
        el.innerHTML = opts.body_content;
        document.body.append(el);
        return el;
    }),
}));

globalThis.def = globalThis.def ?? (value => value);

const { default: UIWindowCardVerificationRequired } = await import('./UIWindowCardVerificationRequired.js');

const win = () => jQuery('.window-card-verification');

/** Opens the window with the server's answers, in order: a function gets the ajax options. */
const open = async (...answers) => {
    vi.spyOn(jQuery, 'ajax').mockImplementation(async (opts) => {
        await answers.shift()?.(opts);
        opts.complete?.();
    });
    void UIWindowCardVerificationRequired({});
    await vi.waitFor(() => expect(jQuery.ajax).toHaveBeenCalled());
};

const ready = (opts) => opts.success({ publishable_key: 'pk_test', client_secret: 'secret' });

beforeEach(() => {
    document.body.innerHTML = '';
    globalThis.$ = jQuery;
    globalThis.i18n = (key) => key;
    globalThis.html_encode = (value) => String(value);
    window.icons = { 'card.svg': '' };
    window.handle401 = vi.fn();
    window.Stripe = () => ({
        elements: () => ({ create: () => ({ mount: () => {}, destroy: () => {} }) }),
        confirmSetup: async () => ({ setupIntent: { id: 'seti_1' } }),
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    delete window.Stripe;
});

describe('UIWindowCardVerificationRequired', () => {
    it('takes every label from the dictionary', async () => {
        await open(ready);
        expect(win().find('h3').text()).toBe('card_verify_title');
        expect(win().find('.card-step-form').text()).toContain('card_verify_intro');
        expect(win().find('.card-step-unavailable').text()).toContain('card_unavailable');
        await vi.waitFor(() => expect(win().find('.card-verify-btn').text()).toBe('card_verify_btn'));
    });

    it('explains a device that could not be verified', async () => {
        await open((opts) => opts.error({ responseJSON: { reason: 'device_unverifiable', error: 'From the server.' } }));
        await vi.waitFor(() => expect(win().find('.error').text()).toBe('verification_device_unverifiable'));
    });

    it.each([
        ['card_already_used', 'card_already_used'],
        ['card_not_accepted', 'card_not_accepted'],
        ['anything_else', 'card_declined'],
    ])('explains a card refused with %s', async (reason, key) => {
        await open(ready, (opts) => opts.success({ card_verified: false, reason }), ready);
        await vi.waitFor(() => expect(win().find('.card-step-form').css('display')).not.toBe('none'));
        win().find('.card-verify-btn').trigger('click');
        await vi.waitFor(() => expect(win().find('.error').text()).toBe(key));
    });
});
