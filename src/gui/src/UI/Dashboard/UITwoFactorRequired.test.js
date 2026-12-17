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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import jQuery from '../../lib/jquery-3.6.1/jquery-3.6.1.min.js';

vi.mock('../../util/openid.js', () => ({ openRevalidatePopup: vi.fn(async () => {}) }));
vi.mock('../UIQRCode.js', () => ({ default: vi.fn() }));
vi.mock('../UIWindowManageSessions.js', () => ({ default: vi.fn() }));
vi.mock('../UIWindowEmailConfirmationRequired.js', () => ({ default: vi.fn() }));
vi.mock('../UIWindowPhoneVerificationRequired.js', () => ({ default: vi.fn() }));
vi.mock('../UIWindowCardVerificationRequired.js', () => ({ default: vi.fn() }));

globalThis.$ = jQuery;
globalThis.jQuery = jQuery;
globalThis.i18n = (key) => key;
globalThis.html_encode = (value) => String(value ?? '');
window.html_encode = globalThis.html_encode;
window.requestAnimationFrame = (fn) => setTimeout(fn, 0);
window.matchMedia = () => ({ matches: false });

const { openVerificationGateWindow } = await import('../../helpers/verification_gates.js');
const { default: TabSecurity } = await import('./TabSecurity.js');

const reply = (status, data = {}) => new Response(JSON.stringify(data), { status });
const settle = async () => {
    for ( let i = 0; i < 10; i++ ) await new Promise(resolve => setTimeout(resolve, 0));
};
// A closed overlay stays in the page while it fades out.
const shown = (selector) => $(`.dashboard-dialog-show ${selector}`);
const prompt = () => shown('[role="alertdialog"]');
const setupDialog = () => shown('.dashboard-tfa-dialog');
const press = async (label) => {
    shown('button').filter((_, el) => el.textContent === label).trigger('click');
    await settle();
};

const finishSetup = async () => {
    fetch.mockResolvedValueOnce(reply(200, { url: 'otpauth://totp/a?secret=ABC', codes: ['A1'] }));
    fetch.mockResolvedValueOnce(reply(200));
    $('.dashboard-form-input[name="password"]').val('hunter2');
    $('.tfa-action[data-screen="0"]').trigger('click');
    await settle();
    $('.tfa-action[data-screen="1"]').trigger('click');
    $('.tfa-confirmations input').prop('checked', true).trigger('change');
    $('.tfa-action[data-screen="2"]').trigger('click');
    [...'123456'].forEach((digit, i) => $('.login-2fa-code-inputs input').eq(i).val(digit).trigger('input'));
    await settle();
    // What whoami answers from here on.
    server.requires2faSetup = false;
    $('.tfa-action[data-screen="4"]').trigger('click');
    await settle();
};

/** What the server says about the account. */
let server;

const ACCOUNTS = [
    ['a seat', { email: null, email_confirmed: 0, team: { uid: 't-1', name: 'Acme', role: 'member' } }],
    ['an admin who joined, with an unconfirmed email', { email: 'a@b.c', email_confirmed: 0 }],
    ['the owner', { email: 'o@b.c', email_confirmed: 1 }],
];

beforeEach(() => {
    document.body.innerHTML = '';
    globalThis.fetch = vi.fn();
    globalThis.puter = { authToken: 'tok-1' };
    window.gui_origin = 'https://puter.test';
    window.api_origin = 'https://api.puter.test';
    window.auth_token = 'tok-1';
    window.logout = vi.fn();
    window.socket = { connected: false, connect: vi.fn() };
    server = { username: 'alice', otp: false, requires2faSetup: true };
    // As it was when the desktop loaded, before the rule was turned on.
    window.user = { username: 'alice', otp: false };
    window.refresh_user_data = vi.fn(async () => {
        window.user = { ...server };
    });
});

describe.each(ACCOUNTS)('2FA a team requires, for %s', (_label, account) => {
    beforeEach(() => Object.assign(server, account));

    it('asks once however many requests are refused, and ends with the setup', async () => {
        const answers = [1, 2, 3].map(() => openVerificationGateWindow('two_factor_required'));
        await settle();
        expect(prompt()).toHaveLength(1);
        expect(prompt().text()).toContain('two_factor_required_message');

        await press('two_factor_required_setup');
        expect(prompt()).toHaveLength(0);
        expect(setupDialog()).toHaveLength(1);
        expect(setupDialog().parent().hasClass('dashboard-dialog-above-windows')).toBe(true);

        await finishSetup();
        expect(await Promise.all(answers)).toEqual([true, true, true]);
        expect(shown('')).toHaveLength(0);
        expect(window.user.requires2faSetup).toBe(false);
        expect(window.socket.connect).toHaveBeenCalledTimes(1);
        expect(window.logout).not.toHaveBeenCalled();
    });

    it('offers 2FA in the security tab', () => {
        window.user = { ...server };
        expect(TabSecurity.html()).toContain('toggle-2fa');
    });
});

describe('leaving the 2FA prompt', () => {
    it('logs out', async () => {
        const answer = openVerificationGateWindow('two_factor_required');
        await settle();
        await press('log_out');
        expect(await answer).toBe(false);
        expect(window.logout).toHaveBeenCalledTimes(1);
    });

    it('comes back when the setup is closed unfinished', async () => {
        openVerificationGateWindow('two_factor_required');
        await settle();
        await press('two_factor_required_setup');
        setupDialog().find('.dashboard-dialog-close').trigger('click');
        await settle();
        expect(setupDialog()).toHaveLength(0);
        expect(prompt()).toHaveLength(1);
        await press('log_out');
    });

    it('ends when the rule was turned off meanwhile', async () => {
        const answer = openVerificationGateWindow('two_factor_required');
        await settle();
        await press('two_factor_required_setup');
        server.requires2faSetup = false;
        setupDialog().find('.dashboard-dialog-close').trigger('click');
        await settle();
        expect(await answer).toBe(true);
        expect(prompt()).toHaveLength(0);
    });
});

it('the security tab hides 2FA from an unconfirmed account no team holds to it', () => {
    window.user = { username: 'bob', email: 'b@b.c', email_confirmed: 0, otp: false };
    expect(TabSecurity.html()).not.toContain('toggle-2fa');
});
