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

// As the real window does, opens once: a second one focuses the first and returns nothing.
vi.mock('./UIWindow.js', () => ({
    default: vi.fn(async (opts) => {
        if ( document.querySelector('.window-save-account') ) return undefined;
        const el = document.createElement('div');
        el.className = `window ${opts.window_class}`;
        el.innerHTML = opts.body_content;
        el.onClose = opts.on_close;
        document.body.append(el);
        return el;
    }),
}));
vi.mock('./UIWindowEmailConfirmationRequired.js', () => ({ default: vi.fn(async () => true) }));
vi.mock('../helpers/verification_gates.js', () => ({ runVerificationGates: vi.fn(async () => true) }));
vi.mock('./Auth/authFlow.js', () => ({ deviceFingerprint: vi.fn(async () => 'fp') }));

globalThis.def = globalThis.def ?? (value => value);

const { default: UIWindowSaveAccount } = await import('./UIWindowSaveAccount.js');
const { default: UIWindowEmailConfirmationRequired } = await import('./UIWindowEmailConfirmationRequired.js');
const { runVerificationGates } = await import('../helpers/verification_gates.js');

const PENDING = Symbol('pending');
const settled = (promise) => Promise.race([promise, new Promise((r) => setTimeout(() => r(PENDING), 0))]);
const win = () => jQuery('.window-save-account');

beforeEach(() => {
    document.body.innerHTML = '';
    globalThis.$ = jQuery;
    jQuery.fn.close = function () {
        this.each((_, el) => {
            el.remove();
            el.onClose?.();
        });
        return this;
    };
    globalThis.i18n = (key) => key;
    globalThis.html_encode = (value) => String(value);
    window.icons = {};
    window.uuidv4 = () => 'id-1';
    window.update_auth_data = vi.fn(async () => {});
    window.gui_params = {};
    delete window.turnstile;
    vi.clearAllMocks();
});

afterEach(() => {
    delete jQuery.fn.close;
});

describe('UIWindowSaveAccount', () => {
    it('resolves false when it closes without saving', async () => {
        const result = UIWindowSaveAccount();
        await vi.waitFor(() => expect(win()).toHaveLength(1));
        win().close();
        await expect(result).resolves.toBe(false);
    });

    it('resolves false when one is already open, and leaves that one waiting', async () => {
        const first = UIWindowSaveAccount();
        await vi.waitFor(() => expect(win()).toHaveLength(1));

        await expect(UIWindowSaveAccount()).resolves.toBe(false);
        expect(win()).toHaveLength(1);
        expect(await settled(first)).toBe(PENDING);
    });

    describe('saving', () => {
        const submit = async (user) => {
            const ajax = vi.spyOn(jQuery, 'ajax').mockImplementation(() => {});
            const result = UIWindowSaveAccount();
            await vi.waitFor(() => expect(win()).toHaveLength(1));
            await settled(Promise.resolve());
            win().find('.signup-btn').trigger('click');
            return {
                ajax,
                result,
                request: async () => {
                    await vi.waitFor(() => expect(ajax).toHaveBeenCalled());
                    return ajax.mock.calls.at(-1)[0];
                },
                answer: () => ajax.mock.calls.at(-1)[0].success({ user }),
            };
        };

        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('sends the captcha token and the fingerprint', async () => {
            window.gui_params = { turnstileSiteKey: 'key' };
            window.turnstile = { render: vi.fn(() => 'widget'), reset: vi.fn() };
            const { ajax, request } = await submit();
            await settled(Promise.resolve());
            expect(ajax).not.toHaveBeenCalled();

            window.turnstile.render.mock.calls[0][1].callback('tok');
            const sent = await request();
            expect(JSON.parse(sent.data)).toMatchObject({ 'cf-turnstile-response': 'tok', fingerprint: 'fp' });

            // A refused save needs a fresh token for the next try.
            sent.error({ responseText: JSON.stringify({ message: 'Nope' }) });
            expect(window.turnstile.reset).toHaveBeenCalledWith('widget');
            expect(win().find('.signup-error-msg').text()).toBe('Nope');
            expect(win().find('.signup-btn').prop('disabled')).toBe(false);
        });

        it('says why the captcha failed instead of saving', async () => {
            window.gui_params = { turnstileSiteKey: 'key' };
            window.turnstile = { render: vi.fn(() => 'widget'), reset: vi.fn() };
            const { ajax } = await submit();
            window.turnstile.render.mock.calls[0][1]['error-callback']('110200');
            await vi.waitFor(() => expect(win().find('.signup-error-msg').text()).toBe('captcha_failed'));
            expect(ajax).not.toHaveBeenCalled();
        });

        it('walks through a phone or card check the save came back with', async () => {
            const user = { requires_phone_verification: 1, requires_email_confirmation: 1, email_confirmed: 0 };
            const { request, answer, result } = await submit(user);
            await request();
            await answer();
            expect(runVerificationGates).toHaveBeenCalledWith(user, true, false, false);
            expect(UIWindowEmailConfirmationRequired).not.toHaveBeenCalled();
            await expect(result).resolves.toBe(true);
        });

        it('asks only for the emailed code otherwise', async () => {
            const { request, answer, result } = await submit({ requires_email_confirmation: 1, email_confirmed: 0 });
            await request();
            await answer();
            expect(runVerificationGates).not.toHaveBeenCalled();
            await expect(result).resolves.toBe(true);
        });
    });
});
