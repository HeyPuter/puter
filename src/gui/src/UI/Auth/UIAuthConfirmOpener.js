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

// Asks a sign-in popup's user to confirm the site they are signing in to.
// Used when the token goes through the sign-in relay, which can't tell the
// page that opened the popup from any other.

import { guard_input, INPUT_PROTECTION_MS } from '../UIPermissionDialog.js';
import openAuthFlow, { authHeadHtml, wireAuthHead } from './authFlow.js';

/**
 * Asks whether to sign in to `window.openerOrigin`. The site is named by its
 * host, never by an app's title, which its author chooses.
 *
 * @returns {Promise<boolean>} True only once Continue is pressed.
 */
export default function UIAuthConfirmOpener () {
    const { host } = new URL(window.openerOrigin);
    const flow = openAuthFlow({ page: true, dismissable: false });

    let h = '<div class="dashboard-dialog-body auth-body">';
    h += authHeadHtml(flow, i18n('confirm_opener_title', [host], false), { openerNotice: false });
    h += `<p class="auth-subtitle auth-confirm-opener-text">${i18n('confirm_opener_access', [host])}</p>`;
    h += `<p class="auth-subtitle auth-confirm-opener-text">${i18n('confirm_opener_warning', [host])}</p>`;
    h += '</div>';
    h += '<div class="dashboard-dialog-footer auth-footer">';
    h += `<button type="button" class="dashboard-dialog-btn dashboard-dialog-btn-quiet auth-confirm-opener-cancel">${i18n('cancel')}</button>`;
    h += `<button type="button" class="dashboard-dialog-btn dashboard-dialog-btn-primary auth-confirm-opener-continue" disabled>${i18n('continue')}</button>`;
    h += '</div>';

    let input_guard = null;
    // No autofocus: a stray Enter must not answer.
    const $screen = flow.push({ name: 'confirm-opener', html: h, autofocus: false, onLeave: () => input_guard?.stop() });
    wireAuthHead($screen);

    const $continue = $screen.find('.auth-confirm-opener-continue');
    input_guard = guard_input({
        win: window,
        doc: document,
        dialog: $screen.get(0),
        ms: INPUT_PROTECTION_MS,
        on_change: (ready) => $continue.prop('disabled', ! ready),
    });
    $continue.on('click', () => flow.finish(true));
    $screen.find('.auth-confirm-opener-cancel').on('click', () => flow.finish(false));

    return flow.result;
}
