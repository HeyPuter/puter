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

// What the login and signup forms do with an address whose organization
// signs in through an identity provider.

import { lookUpSso } from '../../helpers/signInOptions.js';
import { authHeadHtml, setAuthStatus, wireAuthHead } from './authFlow.js';
import { providerOffered, renderProviderButtons, suggestProviderButton } from './authProviders.js';

// Lookups of one address that may fail before the form stops asking.
const MAX_LOOKUPS = 2;
// Addresses a form remembers the answer for.
const MAX_REMEMBERED = 20;

/** @typedef {import('../../helpers/signInOptions.js').SsoOption} SsoOption */

/**
 * Shows the screen that sends `email` to its organization's provider. Back
 * returns to the form.
 *
 * @param {import('./authFlow.js').AuthFlow} flow
 * @param {object} opts
 * @param {string} opts.email
 * @param {SsoOption} opts.sso
 * @param {'login'|'signup'} opts.kind
 * @param {() => void} [opts.onPassword] Offers a password instead; runs once
 *   the form is showing again.
 * @returns {Promise<boolean>} False when the provider can't be drawn here.
 */
export async function pushSsoScreen (flow, { email, sso, kind, onPassword }) {
    const $list = $('<div class="auth-provider-list"></div>');
    const drawn = await renderProviderButtons($list, {
        kind,
        flow,
        referrer: () => flow.options.referrer ?? window.referrerStr ?? window.openerOrigin,
        only: sso,
    });
    if ( ! drawn || flow.isClosed() ) return false;

    let h = '<div class="dashboard-dialog-body auth-body">';
    h += authHeadHtml(flow, i18n('sso_required_title', [], false), { openerNotice: false });
    h += `<p class="auth-subtitle auth-sso-notice">${i18n('sso_required_notice', [email])}</p>`;
    h += '<div class="auth-providers auth-sso-provider"></div>';
    if ( onPassword ) {
        h += `<div class="auth-link-row auth-sso-password-row"><button type="button" class="auth-link auth-sso-use-password">${i18n('sso_use_password_instead')}</button></div>`;
    }
    h += '</div>';
    h += '<div class="dashboard-dialog-footer auth-footer">';
    h += `<button type="button" class="auth-link auth-sso-change-email">${i18n('sso_use_different_email')}</button>`;
    h += '</div>';

    const $screen = flow.push({ name: 'sso', html: h });
    $screen.find('.auth-sso-provider').append($list);
    wireAuthHead($screen);
    $screen.find('.auth-sso-change-email').on('click', () => flow.back());
    $screen.find('.auth-sso-use-password').on('click', () => {
        if ( flow.isBusy() ) return;
        flow.back();
        onPassword();
    });
    return true;
}

/**
 * A form's check of the address typed into it. The form is busy while `run`
 * is out.
 *
 * @param {object} opts
 * @param {import('./authFlow.js').AuthFlow} opts.flow
 * @param {jQuery} opts.$screen The form's screen, with its provider buttons.
 * @param {'login'|'signup'} opts.kind
 * @param {Promise<unknown>} opts.providers Settles once the screen's provider
 *   buttons are drawn.
 * @param {() => void} [opts.onPassword] Lets an address that has to use a
 *   provider ask for the password instead; runs when it does.
 */
export const ssoCheck = ({ flow, $screen, kind, providers, onPassword }) => {
    /** @type {Map<string, SsoOption | null>} */
    const answers = new Map();
    /** @type {Map<string, number>} */
    const failures = new Map();
    /** The address the notice and marked button are for. */
    let shown_for = null;
    let noticed = false;
    /** The address that chose its password over its provider. */
    let password_for = null;

    const $buttons = () => $screen.find('.auth-provider-list');

    const answerFor = async (address) => {
        if ( answers.has(address) ) return answers.get(address);
        const failed = failures.get(address) ?? 0;
        if ( failed >= MAX_LOOKUPS ) return null;
        const sso = await lookUpSso(address);
        if ( sso === undefined ) {
            failures.set(address, failed + 1);
            return null;
        }
        if ( answers.size >= MAX_REMEMBERED ) answers.clear();
        answers.set(address, sso);
        return sso;
    };

    /** Marks the provider's button; says it is offered where a password works too. */
    const suggest = (sso) => {
        const listed = suggestProviderButton($buttons(), sso?.provider);
        noticed = listed && ! sso.required;
        if ( noticed ) setAuthStatus($screen, i18n('sso_offered_notice', [sso.label], false), { kind: 'info' });
        return noticed;
    };

    /** Buttons drawn after the check still get their mark. */
    const suggestOnceDrawn = async (address, sso) => {
        await providers;
        if ( shown_for === address && ! flow.isClosed() ) suggest(sso);
    };

    return {
        /**
         * @param {string} address
         * @returns {Promise<'form' | 'provider' | 'closed'>} `form`: go on
         *   with the form. `provider`: the provider's screen is showing.
         *   `closed`: the flow was dismissed meanwhile.
         */
        async run (address) {
            const sso = window.is_email(address) ? await answerFor(address) : null;
            // Asked each time: a listing that was slow may have arrived since.
            const offered = !! sso && await providerOffered(flow, sso.provider);
            if ( flow.isClosed() ) return 'closed';

            if ( offered && sso.required && password_for !== address ) {
                const usePassword = onPassword && (() => {
                    password_for = address;
                    onPassword();
                });
                if ( await pushSsoScreen(flow, { email: address, sso, kind, onPassword: usePassword }) ) return 'provider';
                if ( flow.isClosed() ) return 'closed';
            }

            shown_for = address;
            // Also clears what an earlier attempt left there.
            if ( ! suggest(sso) ) setAuthStatus($screen, '');
            if ( sso && ! offered ) void suggestOnceDrawn(address, sso);
            return 'form';
        },
        /** Takes back what was shown for an address that has since changed. */
        clear () {
            if ( shown_for === null ) return;
            shown_for = null;
            suggestProviderButton($buttons());
            if ( noticed ) setAuthStatus($screen, '');
            noticed = false;
        },
    };
};
