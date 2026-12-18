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

/*
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reply, resetAuthGlobals, screen, tick } from './authTestSetup.js';

// The account checks' windows, which neither screen reaches here.
vi.mock('../UIWindowEmailConfirmationRequired.js', () => ({ default: vi.fn() }));
vi.mock('../UIWindowPhoneVerificationRequired.js', () => ({ default: vi.fn() }));
vi.mock('../UIWindowCardVerificationRequired.js', () => ({ default: vi.fn() }));
vi.mock('../Dashboard/UITwoFactorRequired.js', () => ({ default: vi.fn() }));

const { activeAuthFlow } = await import('./authFlow.js');
const { default: UIAuthLogin } = await import('./UIAuthLogin.js');
const { default: UIAuthSignup } = await import('./UIAuthSignup.js');

const OPTIONS_URL = 'https://puter.test/auth/sign-in-options';
const okta = { provider: 'okta', label: 'Okta', required: true };

/** Serves the provider listing and answers the address check with `sso`. */
const serve = (sso, listing = { providers: ['google', 'okta'] }) => {
    globalThis.fetch = vi.fn(async (url) => (url === OPTIONS_URL
        ? (typeof sso === 'function' ? sso() : reply(200, { sso }))
        : reply(200, listing)));
};
const asked = () => fetch.mock.calls.filter(([url]) => url === OPTIONS_URL).map(([, init]) => JSON.parse(init.body));
const captureAjax = () => {
    const calls = [];
    vi.spyOn($, 'ajax').mockImplementation((opts) => {
        calls.push(opts);
    });
    return calls;
};
const passwordParked = () => $('[data-field="password"]').hasClass('auth-field-parked');
const continueWith = (form, field, value) => {
    $(`[name="${field}"]`).val(value);
    $(form).trigger('submit');
};
/** Clicks a provider button and returns where it sent the page. */
const startedAt = ($button) => {
    const assign = vi.fn();
    const original = window.location;
    delete window.location;
    window.location = { ...original, set href (url) {
        assign(url);
    }, get href () {
        return original.href;
    } };
    try {
        $button.trigger('click');
    } finally {
        window.location = original;
    }
    return assign.mock.calls[0]?.[0];
};

beforeEach(() => {
    resetAuthGlobals();
    delete window.getDeviceFingerprint;
});
afterEach(() => {
    activeAuthFlow()?.finish(false);
    vi.restoreAllMocks();
});

describe('login, email first', () => {
    it('asks for the account alone, keeping the password in the form for a password manager', () => {
        void UIAuthLogin();
        expect(passwordParked()).toBe(true);
        expect($('[name="password"]').attr('tabindex')).toBe('-1');
        expect($('[name="email_or_username"]').attr('autocomplete')).toBe('username');
        expect($('[name="password"]').attr('autocomplete')).toBe('current-password');
        expect($('[name="password"]').closest('form').get(0)).toBe($('[name="email_or_username"]').closest('form').get(0));
        expect($('.auth-forgot-row').prop('hidden')).toBe(true);
        expect($('.login-btn').text()).toBe('continue');
    });

    it('takes a username straight to the password, asking nothing about it', async () => {
        serve(okta);
        void UIAuthLogin();
        continueWith('.login-form', 'email_or_username', 'someone');
        await vi.waitFor(() => expect(passwordParked()).toBe(false));
        expect($('[name="password"]').attr('tabindex')).toBeUndefined();
        expect($('.auth-forgot-row').prop('hidden')).toBe(false);
        expect($('.login-btn').text()).toBe('log_in');
        expect(document.activeElement).toBe($('[name="password"]').get(0));
        expect(asked()).toEqual([]);
    });

    it('opens on the password for a prefilled username', () => {
        void UIAuthLogin({ email_or_username: 'someone' });
        expect(passwordParked()).toBe(false);
        expect($('.login-btn').text()).toBe('log_in');
    });

    it('takes an address with no provider to the password', async () => {
        serve(null);
        void UIAuthLogin();
        continueWith('.login-form', 'email_or_username', ' someone@example.com ');
        await vi.waitFor(() => expect(passwordParked()).toBe(false));
        expect(asked()).toEqual([{ email: 'someone@example.com' }]);
        expect(screen().attr('data-screen')).toBe('login');
        expect(screen().find('.dashboard-form-status').text()).toBe('');
    });

    it('sends an address that has to use a provider to it, with a way back to change the address', async () => {
        serve(okta);
        const calls = captureAjax();
        void UIAuthLogin({ referrer: 'ref' });
        continueWith('.login-form', 'email_or_username', 'someone@corp.example');
        await vi.waitFor(() => expect(screen().attr('data-screen')).toBe('sso'));
        expect(screen().find('input')).toHaveLength(0);
        expect(screen().find('.auth-sso-notice').text()).toBe('sso_required_notice:someone@corp.example');
        const $button = screen().find('.auth-provider-btn');
        expect($button).toHaveLength(1);
        expect($button.text()).toBe('continue_with_provider:Okta');
        expect(startedAt($button)).toBe('https://puter.test/auth/oidc/okta/start?flow=login&referrer=ref');

        screen().find('.auth-sso-change-email').trigger('click');
        expect(screen().attr('data-screen')).toBe('login');
        expect($('.auth-screen')).toHaveLength(1);
        expect(passwordParked()).toBe(true);
        expect($('[name="email_or_username"]').prop('disabled')).toBe(false);

        // Asked once per address.
        $('.login-form').trigger('submit');
        await vi.waitFor(() => expect(screen().attr('data-screen')).toBe('sso'));
        expect(asked()).toHaveLength(1);
        expect(calls).toHaveLength(0);
    });

    it('does not send a password a password manager filled in for such an address', async () => {
        serve(okta);
        const calls = captureAjax();
        void UIAuthLogin();
        $('[name="password"]').val('filled-in');
        continueWith('.login-form', 'email_or_username', 'someone@corp.example');
        await vi.waitFor(() => expect(screen().attr('data-screen')).toBe('sso'));
        expect(calls).toHaveLength(0);
    });

    it('logs in at once when a password manager filled both fields', async () => {
        serve(null);
        const calls = captureAjax();
        void UIAuthLogin();
        $('[name="password"]').val('filled-in');
        continueWith('.login-form', 'email_or_username', 'someone@example.com');
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        expect(JSON.parse(calls[0].data)).toEqual({ email: 'someone@example.com', password: 'filled-in' });
        // A refusal leaves the password on screen to correct.
        expect(passwordParked()).toBe(false);
    });

    it('puts an offered provider forward and still takes the password', async () => {
        serve({ ...okta, required: false });
        void UIAuthLogin();
        await vi.waitFor(() => expect($('.auth-provider-btn')).toHaveLength(2));
        continueWith('.login-form', 'email_or_username', 'someone@corp.example');
        await vi.waitFor(() => expect(passwordParked()).toBe(false));
        expect(screen().attr('data-screen')).toBe('login');
        const order = () => screen().find('.auth-provider-btn').map((_, el) => el.getAttribute('data-provider')).get();
        expect(order()).toEqual(['google', 'okta']);
        expect(screen().find('.auth-provider-btn-suggested').attr('data-provider')).toBe('okta');
        expect(screen().find('.dashboard-form-status').text()).toBe('sso_offered_notice:Okta');

        // Typing another address takes the suggestion away at once.
        $('[name="email_or_username"]').val('someone@example.com').trigger('input');
        expect(screen().find('.auth-provider-btn-suggested')).toHaveLength(0);
        expect(screen().find('.dashboard-form-status').text()).toBe('');
        expect(order()).toEqual(['google', 'okta']);
    });

    it('lets an address that has to use a provider try its password instead', async () => {
        serve(okta);
        const calls = captureAjax();
        void UIAuthLogin();
        continueWith('.login-form', 'email_or_username', 'owner@corp.example');
        await vi.waitFor(() => expect(screen().attr('data-screen')).toBe('sso'));
        screen().find('.auth-sso-use-password').trigger('click');
        expect(screen().attr('data-screen')).toBe('login');
        expect($('.auth-screen')).toHaveLength(1);
        expect(passwordParked()).toBe(false);
        expect($('.auth-forgot-row').prop('hidden')).toBe(false);
        expect(document.activeElement).toBe($('[name="password"]').get(0));

        $('[name="password"]').val('the-password');
        $('.login-form').trigger('submit');
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        expect(JSON.parse(calls[0].data)).toEqual({ email: 'owner@corp.example', password: 'the-password' });
        expect($('.auth-screen')).toHaveLength(1);
        // The server's refusal, for an address that may not, shows on the form.
        calls[0].error({ status: 403, responseText: JSON.stringify({ code: 'sso_required', message: 'Sign in with Okta instead.' }) });
        await vi.waitFor(() => expect(screen().find('.dashboard-form-status').text()).toBe('Sign in with Okta instead.'));

        // Another address on the domain is sent to the provider again.
        continueWith('.login-form', 'email_or_username', 'other@corp.example');
        await vi.waitFor(() => expect(screen().attr('data-screen')).toBe('sso'));
    });

    it('drops an unseen password when the account it was filled in for is changed', async () => {
        serve(null);
        const calls = captureAjax();
        void UIAuthLogin();
        $('[name="email_or_username"]').val('alice@example.com');
        $('[name="password"]').val('alices-password');
        $('[name="email_or_username"]').val('bob@example.com').trigger('input');
        $('.login-form').trigger('submit');
        await vi.waitFor(() => expect(passwordParked()).toBe(false));
        expect($('[name="password"]').val()).toBe('');
        expect(calls).toHaveLength(0);
    });

    it('drops it too when the address is changed after coming back from the provider screen', async () => {
        serve(okta);
        const calls = captureAjax();
        void UIAuthLogin();
        $('[name="password"]').val('filled-in');
        continueWith('.login-form', 'email_or_username', 'someone@corp.example');
        await vi.waitFor(() => expect(screen().attr('data-screen')).toBe('sso'));
        screen().find('.auth-sso-change-email').trigger('click');
        serve(null);
        $('[name="email_or_username"]').val('bob@example.com').trigger('input');
        $('.login-form').trigger('submit');
        await vi.waitFor(() => expect(passwordParked()).toBe(false));
        expect(calls).toHaveLength(0);
    });

    it('keeps a password filled in just before its account, and one the user can see', async () => {
        serve(null);
        const calls = captureAjax();
        void UIAuthLogin();
        $('[name="password"]').val('filled-in').trigger('input');
        $('[name="email_or_username"]').val('someone@example.com').trigger('input');
        expect($('[name="password"]').val()).toBe('filled-in');
        $('.login-form').trigger('submit');
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        calls[0].error({ status: 400, responseText: '{"message":"Wrong"}' });
        await vi.waitFor(() => expect($('[name="email_or_username"]').prop('disabled')).toBe(false));
        // On the password step the field is in plain sight.
        $('[name="password"]').val('typed');
        $('[name="email_or_username"]').val('other@example.com').trigger('input');
        expect($('[name="password"]').val()).toBe('typed');
    });

    it('sends one login for two submits in a row', async () => {
        serve(null);
        const calls = captureAjax();
        void UIAuthLogin({ email_or_username: 'someone' });
        $('[name="password"]').val('the-password');
        $('.login-form').trigger('submit').trigger('submit');
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        calls[0].error({ status: 400, responseText: '{"message":"Wrong"}' });
        await vi.waitFor(() => expect($('[name="email_or_username"]').prop('disabled')).toBe(false));
        // And with the answer for an address already known.
        $('[name="email_or_username"]').val('someone@example.com');
        $('.login-form').trigger('submit');
        await vi.waitFor(() => expect(calls).toHaveLength(2));
        calls[1].error({ status: 400, responseText: '{"message":"Wrong"}' });
        await vi.waitFor(() => expect($('[name="email_or_username"]').prop('disabled')).toBe(false));
        $('.login-form').trigger('submit').trigger('submit');
        await vi.waitFor(() => expect(calls).toHaveLength(3));
        await tick();
        expect(calls).toHaveLength(3);
        expect(asked()).toHaveLength(1);
    });

    it('does not start a provider while the form is busy', async () => {
        let answer;
        serve(() => new Promise((resolve) => {
            answer = resolve;
        }));
        void UIAuthLogin();
        await vi.waitFor(() => expect($('.auth-provider-btn')).toHaveLength(2));
        continueWith('.login-form', 'email_or_username', 'someone@example.com');
        await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
        expect(startedAt($('.oidc-google-btn'))).toBeUndefined();
        answer(reply(200, { sso: null }));
        await vi.waitFor(() => expect(passwordParked()).toBe(false));
        expect(startedAt($('.oidc-google-btn'))).toBe('https://puter.test/auth/oidc/google/start?flow=login');
    });

    it('leaves out a provider listed with an unusable route and keeps the form working', async () => {
        serve(okta, { providers: ['google', 'okta'], details: [{ id: 'okta', label: 'Okta', startUrl: 'https://[' }] });
        void UIAuthLogin();
        await vi.waitFor(() => expect($('.auth-provider-btn')).toHaveLength(1));
        expect($('.auth-providers').prop('hidden')).toBe(false);
        continueWith('.login-form', 'email_or_username', 'someone@corp.example');
        await vi.waitFor(() => expect(passwordParked()).toBe(false));
        expect(screen().attr('data-screen')).toBe('login');
        expect($('[name="email_or_username"]').prop('disabled')).toBe(false);
        expect(activeAuthFlow().isBusy()).toBe(false);
    });

    it('sends the address to its provider once a slow provider listing arrives', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            let list;
            globalThis.fetch = vi.fn((url) => (url === OPTIONS_URL
                ? Promise.resolve(reply(200, { sso: okta }))
                : new Promise((resolve) => {
                    list = resolve;
                })));
            void UIAuthLogin();
            continueWith('.login-form', 'email_or_username', 'someone@corp.example');
            await vi.advanceTimersByTimeAsync(1500);
            expect(passwordParked()).toBe(false);
            expect(activeAuthFlow().isBusy()).toBe(false);

            list(reply(200, { providers: ['google', 'okta'] }));
            await vi.advanceTimersByTimeAsync(0);
            // Marked as soon as it is drawn, and used by the next submit.
            expect(screen().find('.auth-provider-btn-suggested').attr('data-provider')).toBe('okta');
            $('.login-form').trigger('submit');
            await vi.advanceTimersByTimeAsync(0);
            expect(screen().attr('data-screen')).toBe('sso');
            expect(asked()).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('asks again after a failed check, twice at most', async () => {
        serve(() => reply(500, {}));
        void UIAuthLogin();
        for ( let attempt = 1; attempt <= 3; attempt++ ) {
            continueWith('.login-form', 'email_or_username', 'someone@corp.example');
            await vi.waitFor(() => expect(passwordParked()).toBe(false));
            await vi.waitFor(() => expect($('[name="email_or_username"]').prop('disabled')).toBe(false));
            expect(asked()).toHaveLength(Math.min(attempt, 2));
        }
    });

    it.each([
        ['is refused', () => reply(429, { message: 'Too many requests.' })],
        ['fails', () => Promise.reject(new Error('offline'))],
        ['answers nonsense', () => reply(200, { sso: { provider: 7 } })],
    ])('goes on to the password when the check %s', async (_name, answer) => {
        serve(answer);
        void UIAuthLogin();
        continueWith('.login-form', 'email_or_username', 'someone@corp.example');
        await vi.waitFor(() => expect(passwordParked()).toBe(false));
        expect(screen().attr('data-screen')).toBe('login');
        expect($('[name="email_or_username"]').prop('disabled')).toBe(false);
    });

    it('goes on to the password when the check takes too long', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            globalThis.fetch = vi.fn((url, init) => (url === OPTIONS_URL
                ? new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
                : Promise.resolve(reply(200, { providers: ['okta'] }))));
            void UIAuthLogin();
            continueWith('.login-form', 'email_or_username', 'someone@corp.example');
            expect($('.login-btn').hasClass('dashboard-form-busy')).toBe(true);
            await vi.advanceTimersByTimeAsync(4000);
            expect(passwordParked()).toBe(false);
            expect($('.login-btn').hasClass('dashboard-form-busy')).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('asks for the password where the provider cannot be offered', async () => {
        serve(okta, { providers: ['google'] });
        void UIAuthLogin();
        continueWith('.login-form', 'email_or_username', 'someone@corp.example');
        await vi.waitFor(() => expect(passwordParked()).toBe(false));
        expect(screen().attr('data-screen')).toBe('login');
    });
});

describe('signup, email first', () => {
    const detailsHidden = () => ['username', 'password', 'confirm_password']
        .map((name) => $(`[data-field="${name}"]`).prop('hidden'));
    const open = async (options) => {
        void UIAuthSignup(options);
        await vi.waitFor(() => expect($('.signup-with-email-wrapper:not([hidden]), .signup-form:not([hidden])').length).toBeGreaterThan(0));
        $('.signup-with-email-btn').trigger('click');
    };

    it('asks for the email alone, then the rest with the email kept', async () => {
        serve(null);
        await open();
        expect(detailsHidden()).toEqual([true, true, true]);
        expect($('.signup-btn').text()).toBe('continue');
        expect($('.signup-form .dashboard-form-field').first().attr('data-field')).toBe('email');
        continueWith('.signup-form', 'email', 'someone@example.com');
        await vi.waitFor(() => expect(detailsHidden()).toEqual([false, false, false]));
        expect(asked()).toEqual([{ email: 'someone@example.com' }]);
        expect($('[name="email"]').val()).toBe('someone@example.com');
        expect($('.signup-btn').text()).toBe('create_free_account');
        expect(document.activeElement).toBe($('[name="username"]').get(0));
        expect($('[name="username"]').attr('autocomplete')).toBe('username');
        expect($('[name="password"]').attr('autocomplete')).toBe('new-password');
    });

    it('shows the whole form for a prefilled username', () => {
        void UIAuthSignup({ username: 'someone' });
        expect(detailsHidden()).toEqual([false, false, false]);
        expect($('.signup-btn').text()).toBe('create_free_account');
    });

    it('sends an address that has to use a provider to it', async () => {
        serve(okta);
        const calls = captureAjax();
        await open({ referrer: 'app-x' });
        continueWith('.signup-form', 'email', 'someone@corp.example');
        await vi.waitFor(() => expect(screen().attr('data-screen')).toBe('sso'));
        const $button = screen().find('.auth-provider-btn');
        expect($button.text()).toBe('continue_with_provider:Okta');
        expect(startedAt($button)).toBe('https://puter.test/auth/oidc/okta/start?flow=signup&referrer=app-x');
        screen().find('.auth-sso-change-email').trigger('click');
        expect(screen().attr('data-screen')).toBe('signup');
        expect($('[name="email"]').val()).toBe('someone@corp.example');
        expect(detailsHidden()).toEqual([true, true, true]);
        expect(calls).toHaveLength(0);
    });

    it('offers no password in place of a provider it has to use', async () => {
        serve(okta);
        await open();
        continueWith('.signup-form', 'email', 'someone@corp.example');
        await vi.waitFor(() => expect(screen().attr('data-screen')).toBe('sso'));
        expect(screen().find('.auth-sso-use-password')).toHaveLength(0);
    });

    it('sends one signup for two submits in a row', async () => {
        serve(null);
        const calls = captureAjax();
        await open();
        continueWith('.signup-form', 'email', 'someone@example.com');
        await vi.waitFor(() => expect(detailsHidden()).toEqual([false, false, false]));
        $('[name="username"]').val('someone');
        $('[name="password"], [name="confirm_password"]').val('a-Strong-pass-1');
        $('.signup-form').trigger('submit').trigger('submit');
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        await tick();
        expect(calls).toHaveLength(1);
    });

    it('checks an address changed after the rest of the form showed', async () => {
        serve(null);
        const calls = captureAjax();
        await open();
        continueWith('.signup-form', 'email', 'someone@example.com');
        await vi.waitFor(() => expect(detailsHidden()).toEqual([false, false, false]));
        $('[name="username"]').val('someone');
        $('[name="password"], [name="confirm_password"]').val('a-Strong-pass-1');
        serve(okta);
        continueWith('.signup-form', 'email', 'someone@corp.example');
        await vi.waitFor(() => expect(screen().attr('data-screen')).toBe('sso'));
        expect(calls).toHaveLength(0);
    });

    it('goes on to the rest of the form when the check fails', async () => {
        serve(() => reply(500, {}));
        await open();
        continueWith('.signup-form', 'email', 'someone@corp.example');
        await vi.waitFor(() => expect(detailsHidden()).toEqual([false, false, false]));
    });
});
