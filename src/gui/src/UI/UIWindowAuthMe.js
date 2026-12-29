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

import UIWindow from './UIWindow.js';
import { confirmationSatisfied } from '../util/authmeGrant.js';
import { guard_input, INPUT_PROTECTION_MS } from './UIPermissionDialog.js';

/**
 * UIWindowAuthMe - Authorization dialog for redirecting with auth token
 *
 * Shows a security-focused dialog asking the user to approve redirecting
 * to a third-party URL with their authentication token.
 *
 * Two grades of grant, because they are not remotely equivalent:
 *
 *   - Default: a restricted API token. Can use the API on the user's behalf
 *     but is rejected by every account-management endpoint.
 *   - `full_token`: a full account session. Can do anything the user can,
 *     account settings included. Only offered when the caller explicitly asks
 *     for it, and approval requires typing a confirmation phrase — a single
 *     click is too cheap for a credential that is game over if it leaks.
 *
 * @param {Object} options
 * @param {string} options.redirect_url - The URL to redirect to after approval
 * @param {boolean} [options.full_token] - Request a full account session
 *   instead of a restricted API token. Adds the type-to-confirm step.
 * @param {string | null} [options.forwards_to] - The host a relay passes the
 *   grant on to; shown as the destination, with the relay named beneath it.
 * @returns {Promise<boolean>} - Resolves to true if approved, false if cancelled
 */
async function UIWindowAuthMe (options = {}) {
    return new Promise(async (resolve) => {
        const redirectURL = options.redirect_url;
        const fullToken = !!options.full_token;
        const forwardsTo = options.forwards_to || null;
        // Typing this is what approves a full-session grant. Compared
        // case-insensitively and trimmed — deliberate, not a spelling test.
        const confirmPhrase = i18n('authme_full_token_confirm_phrase');

        // Parse the URL to show domain prominently
        let urlDisplay;
        let urlHostname;
        try {
            const parsed = new URL(redirectURL);
            urlHostname = parsed.hostname;
            urlDisplay = parsed.origin + parsed.pathname;
            if ( urlDisplay.length > 60 ) {
                urlDisplay = `${urlDisplay.substring(0, 57) }...`;
            }
        } catch ( e ) {
            urlHostname = redirectURL;
            urlDisplay = redirectURL;
        }

        let h = '';

        // Header with icon. Red for a full-session grant so the two grades
        // don't look alike at a glance.
        h += `<div style="
            display: flex;
            flex-direction: column;
            align-items: center;
            padding: 30px 20px 20px;
            background: ${fullToken
        ? 'linear-gradient(135deg, #dc2626 0%, #991b1b 100%)'
        : 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)'};
            border-bottom: 1px solid #ced7e1;
        ">`;

        // Shield/Key icon for authorization
        h += `<div style="
            width: 60px;
            height: 60px;
            background: rgba(255,255,255,0.2);
            border-radius: 16px;
            display: flex;
            align-items: center;
            justify-content: center;
            margin-bottom: 14px;
        ">`;
        h += `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
            <path d="M9 12l2 2 4-4"/>
        </svg>`;
        h += '</div>';

        h += `<h2 style="margin: 0; font-size: 17px; font-weight: 600; color: white;">${fullToken ? i18n('authme_full_token_title') : i18n('authorization_required')}</h2>`;
        h += `<p style="margin: 6px 0 0; font-size: 13px; color: rgba(255,255,255,0.85); text-align: center; line-height: 1.4;">${fullToken ? i18n('authme_full_token_request') : i18n('external_site_auth_request')}</p>`;
        h += '</div>';

        // Content area
        h += '<div style="padding: 20px;">';

        // Destination URL display
        h += '<div style="margin-bottom: 16px;">';
        h += `<label style="display: block; font-size: 12px; font-weight: 500; color: #6b7280; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px;">${i18n('redirect_destination')}</label>`;
        h += `<div style="
            background: #f3f4f6;
            border: 1px solid #e5e7eb;
            border-radius: 8px;
            padding: 12px 14px;
            font-family: monospace;
            font-size: 13px;
            color: #374151;
            word-break: break-all;
            line-height: 1.4;
        ">`;
        // The grant ends up wherever a relay passes it, so that host leads.
        h += `<strong style="color: #1f2937;">${html_encode(forwardsTo ?? urlHostname)}</strong>`;
        h += `<div style="font-size: 12px; color: #6b7280; margin-top: 4px;">${
            forwardsTo
                ? i18n('authme_forwarded_through', { host: urlHostname })
                : html_encode(urlDisplay)
        }</div>`;
        h += '</div>';
        h += '</div>';

        // What will be shared
        h += `<div style="
            background: #f9fafb;
            border: 1px solid #e5e7eb;
            border-radius: 8px;
            padding: 12px 14px;
            margin-bottom: 20px;
        ">`;
        h += `<p style="margin: 0 0 8px; font-size: 12px; font-weight: 500; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px;">${i18n('will_be_shared')}</p>`;
        h += '<div style="display: flex; align-items: center; gap: 8px;">';
        h += `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#6b7280" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>
        </svg>`;
        h += `<span style="font-size: 13px; color: ${fullToken ? '#991b1b' : '#374151'}; font-weight: ${fullToken ? '600' : 'normal'};">${fullToken ? i18n('shared_full_token') : i18n('shared_api_token')}</span>`;
        h += '</div>';
        if ( fullToken ) {
            // Itemized rather than prose: the point is that the user can see
            // what they are handing over, and a paragraph gets skimmed.
            h += '<ul style="margin: 10px 0 0; padding-left: 18px; font-size: 12px; color: #374151; line-height: 1.6;">';
            for ( const key of [
                'shared_full_token_item_files',
                'shared_full_token_item_account',
                'shared_full_token_item_act',
            ] ) {
                h += `<li>${i18n(key)}</li>`;
            }
            h += '</ul>';
            h += `<p style="margin: 10px 0 0; font-size: 12px; color: #6b7280; line-height: 1.4;">${i18n('shared_full_token_note')}</p>`;
        } else {
            h += `<p style="margin: 8px 0 0; font-size: 12px; color: #6b7280; line-height: 1.4;">${i18n('shared_api_token_note')}</p>`;
        }
        h += '</div>';

        // Type-to-confirm. Only for a full-session grant — the restricted
        // token can't touch the account, so a click is proportionate there.
        if ( fullToken ) {
            h += '<div style="margin-bottom: 20px;">';
            // Who / what / where, in the one sentence read at the moment of
            // acting: the phrase alone doesn't say which account is being
            // handed to which destination.
            const username = window.user?.username;
            h += `<label style="display: block; font-size: 13px; color: #374151; margin-bottom: 8px; line-height: 1.4;">${
                username
                    ? i18n('authme_full_token_confirm_label', {
                        phrase: confirmPhrase,
                        host: urlHostname,
                        username,
                    })
                    : i18n('authme_full_token_confirm_label_no_user', {
                        phrase: confirmPhrase,
                        host: urlHostname,
                    })
            }</label>`;
            h += `<input type="text" class="authme-confirm-input" autocomplete="off" spellcheck="false" autocapitalize="off" style="
                width: 100%;
                box-sizing: border-box;
                padding: 10px 12px;
                border: 1px solid #d1d5db;
                border-radius: 8px;
                font-size: 14px;
                font-family: monospace;
            " placeholder="${html_encode(confirmPhrase)}">`;
            h += '</div>';
        }

        // Buttons
        h += '<div style="display: flex; gap: 10px;">';
        h += `<button type="button" class="authme-cancel button button-default" style="flex: 1;">${i18n('cancel')}</button>`;
        h += `<button type="button" class="authme-approve button ${fullToken ? 'button-danger' : 'button-primary'}" style="flex: 1;" disabled>${i18n('approve')}</button>`;
        h += '</div>';

        h += '</div>';

        const el_window = await UIWindow({
            title: i18n('authorization_required'),
            app: 'authme-dialog',
            single_instance: true,
            icon: null,
            uid: null,
            is_dir: false,
            body_content: h,
            has_head: false,
            selectable_body: false,
            draggable_body: false,
            allow_context_menu: false,
            is_resizable: false,
            is_droppable: false,
            init_center: true,
            allow_native_ctxmenu: false,
            allow_user_select: false,
            width: 400,
            height: 'auto',
            dominant: true,
            window_class: 'window-authme',
            body_css: {
                width: 'initial',
                height: '100%',
                padding: '0',
                'background-color': 'rgb(255 255 255)',
                'backdrop-filter': 'blur(3px)',
            },
            ...options.window_options,
        });

        // Approve stays disabled until the dialog has been in view long enough to
        // read and the confirmation phrase matches. The click handler re-checks
        // rather than trusting the button state — the `disabled` attribute is a
        // UI affordance, and this is the grant.
        const el_confirm_input = $(el_window).find('.authme-confirm-input');
        const $approve = $(el_window).find('.authme-approve');
        let input_guard = null;
        const approvalAllowed = () => !!input_guard?.ready && (!fullToken
            || confirmationSatisfied(el_confirm_input.val(), confirmPhrase));
        const syncApprove = () => $approve.prop('disabled', !approvalAllowed());
        input_guard = guard_input({
            win: window,
            doc: document,
            dialog: el_window,
            ms: INPUT_PROTECTION_MS,
            on_change: syncApprove,
        });
        el_confirm_input.on('input', syncApprove);

        $approve.on('click', function () {
            if ( ! approvalAllowed() ) return;
            input_guard.stop();
            $(this).addClass('disabled');
            $(el_window).close();
            resolve(true);
        });

        $(el_window).find('.authme-cancel').on('click', function () {
            input_guard.stop();
            $(this).addClass('disabled');
            $approve.addClass('disabled');

            // Show cancelled state
            let cancelledHtml = '';

            // Header with icon
            cancelledHtml += `<div style="
                display: flex;
                flex-direction: column;
                align-items: center;
                padding: 30px 20px 20px;
                background: linear-gradient(135deg, #6b7280 0%, #4b5563 100%);
                border-bottom: 1px solid #ced7e1;
            ">`;
            cancelledHtml += `<div style="
                width: 60px;
                height: 60px;
                background: rgba(255,255,255,0.2);
                border-radius: 16px;
                display: flex;
                align-items: center;
                justify-content: center;
                margin-bottom: 14px;
            ">`;
            cancelledHtml += `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"/>
                <line x1="15" y1="9" x2="9" y2="15"/>
                <line x1="9" y1="9" x2="15" y2="15"/>
            </svg>`;
            cancelledHtml += '</div>';
            cancelledHtml += `<h2 style="margin: 0; font-size: 17px; font-weight: 600; color: white;">${i18n('authorization_cancelled')}</h2>`;
            cancelledHtml += `<p style="margin: 6px 0 0; font-size: 13px; color: rgba(255,255,255,0.85); text-align: center; line-height: 1.4;">${i18n('authorization_cancelled_desc')}</p>`;
            cancelledHtml += '</div>';

            // Content area
            cancelledHtml += '<div style="padding: 20px;">';
            cancelledHtml += `<p style="margin: 0; font-size: 14px; color: #4b5563; text-align: center; line-height: 1.5;">${i18n('authorization_cancelled_message')}</p>`;
            cancelledHtml += '</div>';

            $(el_window).find('.window-body').html(cancelledHtml);
        });

        $(el_window).on('close', () => {
            input_guard.stop();
            resolve(false);
        });
    });
}

def(UIWindowAuthMe, 'ui.window.UIWindowAuthMe');

export default UIWindowAuthMe;
