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
// signs in through an identity provider: a screen with that provider alone
// when it is required, its button put forward when it is only offered.

import { lookUpSso } from '../../helpers/signInOptions.js';
import { authHeadHtml, setAuthStatus, setFormBusy, wireAuthHead } from './authFlow.js';
import { renderProviderButtons, suggestProviderButton } from './authProviders.js';

// How long a form waits for its provider buttons before going on without them.
const PROVIDERS_WAIT_MS = 1500;

/**
 * Shows the screen that sends `email` to its organization's provider. Back
 * returns to the form to change the address.
 *
 * @param {import('./authFlow.js').AuthFlow} flow
 * @param {object} opts
 * @param {string} opts.email
 * @param {import('../../helpers/signInOptions.js').SsoOption} opts.sso
 * @param {'login'|'signup'} opts.kind
 * @returns {Promise<boolean>} False when the provider can't be offered here.
 */
export async function pushSsoScreen (flow, { email, sso, kind }) {
    const $list = $('<div class="auth-provider-list"></div>');
    const offered = await renderProviderButtons($list, {
        kind,
        flow,
        referrer: () => flow.options.referrer ?? window.referrerStr ?? window.openerOrigin,
        only: sso,
    });
    if ( ! offered || flow.isClosed() ) return false;

    let h = '<div class="dashboard-dialog-body auth-body">';
    h += authHeadHtml(flow, i18n('sso_required_title', [], false), { openerNotice: false });
    h += `<p class="auth-subtitle auth-sso-notice">${i18n('sso_required_notice', [email])}</p>`;
    h += '<div class="auth-providers auth-sso-provider"></div>';
    h += '</div>';
    h += '<div class="dashboard-dialog-footer auth-footer">';
    h += `<button type="button" class="auth-link auth-sso-change-email">${i18n('sso_use_different_email')}</button>`;
    h += '</div>';

    const $screen = flow.push({ name: 'sso', html: h });
    $screen.find('.auth-sso-provider').append($list);
    wireAuthHead($screen);
    $screen.find('.auth-sso-change-email').on('click', () => flow.back());
    flow.focus();
    return true;
}

/**
 * A form's check of the address typed into it, made once per address with
 * the form busy meanwhile.
 *
 * @param {object} opts
 * @param {import('./authFlow.js').AuthFlow} opts.flow
 * @param {jQuery} opts.$screen The form's screen, with its provider buttons.
 * @param {jQuery} opts.$form
 * @param {'login'|'signup'} opts.kind
 * @param {Promise<unknown>} opts.providers Settles once the screen's provider
 *   buttons are drawn, with null when there are none.
 * @returns {(address: string) => Promise<boolean>} True when the form has
 *   nothing more to do: the address went to its provider's screen, or the
 *   flow closed meanwhile.
 */
export const ssoCheck = ({ flow, $screen, $form, kind, providers }) => {
    /** @type {{ address: string, sso: import('../../helpers/signInOptions.js').SsoOption | null }} */
    let asked = { address: '', sso: null };

    return async (address) => {
        if ( window.is_email(address) && asked.address !== address ) {
            flow.setBusy(true);
            setFormBusy($form, true);
            const [sso, listed] = await Promise.all([
                lookUpSso(address),
                Promise.race([providers, new Promise((resolve) => setTimeout(resolve, PROVIDERS_WAIT_MS, null))]),
            ]);
            setFormBusy($form, false);
            flow.setBusy(false);
            if ( flow.isClosed() ) return true;
            // Without its button, the sign-in itself says what the address has to use.
            asked = { address, sso: listed ? sso : null };
        }
        const sso = asked.address === address ? asked.sso : null;
        if ( sso?.required && await pushSsoScreen(flow, { email: address, sso, kind }) ) return true;

        // Also clears what an earlier attempt left there.
        const suggested = suggestProviderButton($screen.find('.auth-provider-list'), sso?.provider);
        setAuthStatus($screen, suggested ? i18n('sso_offered_notice', [sso.label], false) : '', { kind: 'info' });
        return flow.isClosed();
    };
};
