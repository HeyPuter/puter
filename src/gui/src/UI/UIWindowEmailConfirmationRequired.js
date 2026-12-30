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
import UIAlert from './UIAlert.js';
import UIWindowCardVerificationRequired from './UIWindowCardVerificationRequired.js';
import UIWindowPhoneVerificationRequired from './UIWindowPhoneVerificationRequired.js';
import postUserProtected from '../helpers/postUserProtected.js';
import { frameSessionIsBorrowed } from '../helpers/borrowedFrameSession.js';

/**
 * Asks for the code sent to the user's email.
 *
 * @returns {Promise<boolean>} True once the email is confirmed, false when the
 *   window closes without it. A logout, from its footer or anywhere else,
 *   leaves it unsettled, so a gate that reopens it on false doesn't race the
 *   logout.
 */
function UIWindowEmailConfirmationRequired (options) {
    return new Promise(async (resolve) => {
        options = options ?? {};
        options.window_options = options.window_options ?? {};
        let final_code = '';
        let is_checking_code = false;
        let logging_out = false;
        let submit_timer = null;
        let code_sent = false;
        let close_after_check = false;

        const submit_btn_txt = i18n('email_confirm_btn');

        let h = '';
        if(options.show_close_button !== false) {
            h += '<div class="qr-code-window-close-btn generic-close-window-button"> &times; </div>';
        }
        h += '<div style="-webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; color: #3e5362; max-width: 350px; margin: 0 auto;">';
        h += `<img src="${html_encode(window.icons['mail.svg'])}" style="display:block; margin:10px auto 10px;">`;
        h += `<h3 style="text-align:center; font-weight: 500; font-size: 20px;">${i18n('confirm_your_email_address')}</h3>`;
        h += '<form>';
        // Opens at boot before the profile has loaded, and an address we do not
        // have yet is no reason to fail to ask for the code.
        const sent_to = window.user?.email
            ? `${i18n('email_code_sent_to')} <strong style="font-weight: 500;">${html_encode(window.user.email)}</strong>`
            : i18n('email_code_sent_to_your_address');
        h += `<p style="text-align:center; padding: 0 20px;">${sent_to}</p>`;
        h += '<div class="error"></div>';
        h += `  <fieldset name="number-code" style="border: none; padding:0;" data-number-code-form>
                <input class="digit-input" type="number" min='0' max='9' name='number-code-0' data-number-code-input='0' required />
                <input class="digit-input" type="number" min='0' max='9' name='number-code-1' data-number-code-input='1' required />
                <input class="digit-input" type="number" min='0' max='9' name='number-code-2' data-number-code-input='2' required />
                <span class="email-confirm-code-hyphen">-</span>
                <input class="digit-input" type="number" min='0' max='9' name='number-code-3' data-number-code-input='3' required />
                <input class="digit-input" type="number" min='0' max='9' name='number-code-4' data-number-code-input='4' required />
                <input class="digit-input" type="number" min='0' max='9' name='number-code-5' data-number-code-input='5' required />
              </fieldset>`;
        h += `<button type="submit" class="button button-block button-primary email-confirm-btn" style="margin-top:10px;" disabled>${submit_btn_txt}</button>`;
        h += '</form>';
        // A dead or mistyped address can be replaced by a dormant account that
        // proves the number it had before; the server decides.
        h += '<form class="email-change-form" style="display:none;" novalidate>';
        h += '<div class="error email-change-error"></div>';
        h += `<label for="email-change-new">${i18n('new_email')}</label>`;
        h += '<input id="email-change-new" class="email-change-new" type="email" autocomplete="email" autocapitalize="off" spellcheck="false" style="width:100%; box-sizing:border-box;" />';
        if ( ! window.user?.oidc_only ) {
            h += `<label for="email-change-password" style="margin-top:10px; display:block;">${i18n('account_password')}</label>`;
            h += '<input id="email-change-password" class="email-change-password" type="password" autocomplete="current-password" style="width:100%; box-sizing:border-box;" />';
        }
        if ( window.user?.otp ) {
            h += `<label for="email-change-code" style="margin-top:10px; display:block;">${i18n('confirm_code_2fa_instruction')}</label>`;
            h += '<input id="email-change-code" class="email-change-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" style="width:100%; box-sizing:border-box;" />';
        }
        h += `<button type="submit" class="button button-block button-primary email-change-submit" style="margin-top:14px;">${i18n('change_email')}</button>`;
        h += '</form>';
        h += '<div class="email-change-sent" style="display:none; text-align:center;">';
        h += '<div class="error email-change-error"></div>';
        h += `<p class="email-change-sent-msg">${i18n('email_change_confirmation_sent')}</p>`;
        h += `<button type="button" class="button button-block button-primary email-change-continue">${i18n('continue')}</button>`;
        h += '</div>';
        h += '<div style="text-align:center; padding:10px; font-size:14px; margin-top:10px;">';
        h += `<span class="send-conf-email">${i18n('resend_confirmation_code')}</span>`;
        // Off where the window opens before this browser's session cookie is
        // the gated account's, or in a frame borrowing a saved account: the
        // change authenticates with that cookie.
        if ( options.change_address !== false && ! frameSessionIsBorrowed() ) {
            h += '<span class="send-conf-email-sep"> &bull; </span>';
            h += `<span class="change-conf-email">${i18n('email_confirm_change_address')}</span>`;
        }
        if ( options.logout_in_footer ) {
            h += ' &bull; ';
            h += `<span class="conf-email-log-out">${i18n('log_out')}</span>`;
        }
        h += '</div>';
        h += '</div>';

        const el_window = await UIWindow({
            title: null,
            icon: null,
            uid: null,
            is_dir: false,
            body_content: h,
            has_head: false,
            selectable_body: false,
            draggable_body: true,
            allow_context_menu: false,
            is_draggable: options.is_draggable ?? true,
            is_droppable: false,
            is_resizable: false,
            stay_on_top: options.stay_on_top ?? false,
            allow_native_ctxmenu: true,
            allow_user_select: true,
            backdrop: true,
            close_on_backdrop_click: false,
            width: 390,
            dominant: true,
            ...options.window_options,
            onAppend: function (el_window) {
                $(el_window).find('.digit-input').first().focus();
            },
            window_class: 'window-confirm-email-using-code',
            window_css: {
                height: 'initial',
            },
            // A code on its way to the server answers for the window, so the
            // window waits for it. One not sent yet isn't sent.
            on_before_exit: () => {
                if ( code_sent && ! logging_out ) {
                    close_after_check = true;
                    return false;
                }
                clearTimeout(submit_timer);
                return true;
            },
            // A no-op after a confirmation, which resolves first.
            on_close: () => {
                if ( ! logging_out && window.auth_token ) resolve(false);
            },
            body_css: {
                padding: '30px',
                width: 'initial',
                height: 'initial',
                'background-color': 'rgb(247 251 255)',
                'backdrop-filter': 'blur(3px)',
            },
        });

        $(el_window).find('.digit-input').first().focus();

        $(el_window).find('.email-confirm-btn').on('click submit', function (e) {
            e.preventDefault();
            e.stopPropagation();

            $(el_window).find('.email-confirm-btn').prop('disabled', true);
            $(el_window).find('.digit-input').prop('disabled', true);
            $(el_window).find('.error').hide();

            // Check if already checking code to prevent multiple requests
            if ( is_checking_code )
            {
                return;
            }
            // Confirm button
            is_checking_code = true;

            // set animation
            $(el_window).find('.email-confirm-btn').html('<svg style="width:20px; margin-top: 5px;" xmlns="http://www.w3.org/2000/svg" height="24" width="24" viewBox="0 0 24 24"><title>circle anim</title><g fill="#fff" class="nc-icon-wrapper"><g class="nc-loop-circle-24-icon-f"><path d="M12 24a12 12 0 1 1 12-12 12.013 12.013 0 0 1-12 12zm0-22a10 10 0 1 0 10 10A10.011 10.011 0 0 0 12 2z" fill="#eee" opacity=".4"></path><path d="M24 12h-2A10.011 10.011 0 0 0 12 2V0a12.013 12.013 0 0 1 12 12z" data-color="color-2"></path></g><style>.nc-loop-circle-24-icon-f{--animation-duration:0.5s;transform-origin:12px 12px;animation:nc-loop-circle-anim var(--animation-duration) infinite linear}@keyframes nc-loop-circle-anim{0%{transform:rotate(0)}100%{transform:rotate(360deg)}}</style></g></svg>');

            submit_timer = setTimeout(() => {
                code_sent = true;
                $.ajax({
                    url: `${window.api_origin }/confirm-email`,
                    type: 'POST',
                    data: JSON.stringify({
                        code: final_code,
                    }),
                    async: true,
                    contentType: 'application/json',
                    headers: {
                        'Authorization': `Bearer ${window.auth_token}`,
                    },
                    statusCode: {
                        401: function (xhr) {
                        window.handle401(xhr);
                    },
                    },
                    success: function (res) {
                        if ( res.email_confirmed ) {
                            // Callers check window.user next, before the refresh lands.
                            if ( window.user ) window.user.email_confirmed = true;
                            resolve(true);
                            code_sent = false;
                            close_after_check = false;
                            $(el_window).close();
                            window.refresh_user_data(window.auth_token);
                        } else {
                            $(el_window).find('.error').not('.email-change-error').html(i18n('email_confirm_code_invalid'));
                            $(el_window).find('.error').fadeIn();
                            $(el_window).find('.digit-input').val('');
                            $(el_window).find('.digit-input').first().focus();
                            $(el_window).find('.email-confirm-btn').prop('disabled', false);
                            $(el_window).find('.digit-input').prop('disabled', false);
                            $(el_window).find('.email-confirm-btn').html(submit_btn_txt);
                        }
                    },
                    error: function (res) {
                        // A network failure has no body to read.
                        $(el_window).find('.error').not('.email-change-error').html(html_encode(res.responseJSON?.error ?? i18n('error_unknown_cause', [], false)));
                        $(el_window).find('.error').fadeIn();
                        $(el_window).find('.digit-input').val('');
                        $(el_window).find('.digit-input').first().focus();
                        $(el_window).find('.email-confirm-btn').prop('disabled', false);
                        $(el_window).find('.digit-input').prop('disabled', false);
                        $(el_window).find('.email-confirm-btn').html(submit_btn_txt);
                    },
                    complete: function () {
                        is_checking_code = false;
                        code_sent = false;
                        if ( close_after_check ) $(el_window).close();
                    },
                });
            }, 1000);
        });

        // send email confirmation
        $(el_window).find('.send-conf-email').on('click', function (e) {
            $(el_window).find('.error').hide();
            $.ajax({
                url: `${window.api_origin }/send-confirm-email`,
                type: 'POST',
                async: true,
                contentType: 'application/json',
                headers: {
                    'Authorization': `Bearer ${window.auth_token}`,
                },
                statusCode: {
                    401: function (xhr) {
                        window.handle401(xhr);
                    },
                },
                success: async function (res) {
                    await UIAlert({
                        message: `A new confirmation code has been sent to <strong>${window.user.email}</strong>.`,
                        body_icon: window.icons['c-check.svg'],
                        stay_on_top: true,
                        backdrop: true,
                    });
                    $(el_window).find('.digit-input').first().focus();
                },
                error: function (res) {
                    $(el_window).find('.error').not('.email-change-error').html(html_encode(res.responseJSON?.error ?? i18n('error_unknown_cause', [], false)));
                    $(el_window).find('.error').fadeIn();
                },
            });
        });

        // -- Replacing the address --
        let changing = false;
        const $codeForm = $(el_window).find('form').first();
        const $changeForm = $(el_window).find('.email-change-form');
        const $changeSent = $(el_window).find('.email-change-sent');
        const showChangeError = ($in, msg) => {
            $in.find('.email-change-error').html(html_encode(msg)).fadeIn();
        };
        const showCodeStep = () => {
            $changeForm.hide();
            $changeSent.hide();
            $codeForm.show();
            $(el_window).find('.send-conf-email, .send-conf-email-sep').show();
            $(el_window).find('.change-conf-email').text(i18n('email_confirm_change_address', [], false));
            $(el_window).find('.digit-input').first().focus();
        };
        $(el_window).find('.change-conf-email').on('click', function () {
            if ( changing ) return;
            if ( $changeForm.is(':visible') || $changeSent.is(':visible') ) {
                showCodeStep();
                return;
            }
            $codeForm.hide();
            $(el_window).find('.send-conf-email, .send-conf-email-sep').hide();
            $changeForm.find('.email-change-error').hide();
            $changeForm.show();
            $(this).text(i18n('back', [], false));
            $changeForm.find('.email-change-new').focus();
        });

        // A phone or card step the account still owes; resolves whether it cleared.
        const clearPendingGate = async (data) => {
            const gate_options = {
                stay_on_top: true,
                has_head: false,
                window_options: { is_draggable: true },
            };
            // The phone window reads which number the code goes to.
            await window.refresh_user_data(window.auth_token);
            return Boolean(data.code === 'card_verification_required'
                ? await UIWindowCardVerificationRequired(gate_options)
                : await UIWindowPhoneVerificationRequired(gate_options));
        };

        $changeForm.on('submit', async function (e) {
            e.preventDefault();
            if ( changing ) return;
            $changeForm.find('.email-change-error').hide();
            const new_email = String($changeForm.find('.email-change-new').val() ?? '').trim();
            const password = $changeForm.find('.email-change-password').val() || undefined;
            const code = $changeForm.find('.email-change-code').val() || undefined;
            if ( ! new_email || (! window.user?.oidc_only && ! password) ) {
                showChangeError($changeForm, i18n('all_fields_required', [], false));
                return;
            }
            if ( new_email.toLowerCase() === String(window.user?.email).toLowerCase() ) {
                showChangeError($changeForm, i18n('email_unchanged', [], false));
                return;
            }
            changing = true;
            $changeForm.find('.email-change-submit').prop('disabled', true);
            try {
                const submit = () => postUserProtected('change-email', { new_email, code }, { password });
                let result = await submit();
                if ( ! result.ok && ['phone_verification_required', 'card_verification_required'].includes(result.data.code) ) {
                    if ( ! await clearPendingGate(result.data) ) return;
                    result = await submit();
                }
                if ( ! result.ok ) {
                    // Nothing on the account from before vouches for the change.
                    showChangeError($changeForm, result.data.code === 'email_confirmation_required'
                        ? i18n('email_change_needs_code', [], false)
                        : result.message);
                    return;
                }
                $changeForm.hide();
                $changeSent.find('.email-change-error').hide();
                $changeSent.show();
            } finally {
                changing = false;
                $changeForm.find('.email-change-submit').prop('disabled', false);
            }
        });

        // The emailed link confirms the new address; this checks it was followed.
        $changeSent.find('.email-change-continue').on('click', async function () {
            $changeSent.find('.email-change-error').hide();
            await window.refresh_user_data(window.auth_token);
            if ( window.user?.email_confirmed || ! window.user?.requires_email_confirmation ) {
                resolve(true);
                $(el_window).close();
                return;
            }
            showChangeError($changeSent, i18n('email_change_not_confirmed', [], false));
        });

        // logout
        $(el_window).find('.conf-email-log-out').on('click', function (e) {
            logging_out = true;
            window.logout();
            $(el_window).close();
        });

        // Elements
        const numberCodeForm = $(el_window).find('[data-number-code-form]').get(0);
        const numberCodeInputs = [...numberCodeForm.querySelectorAll('[data-number-code-input]')];

        // Event listeners
        numberCodeForm.addEventListener('input', ({ target }) => {
            if ( ! target.value.length ) {
                return target.value = null;
            }
            const inputLength = target.value.length;
            let currentIndex = Number(target.dataset.numberCodeInput);
            if ( inputLength === 2 ) {
                const inputValues = target.value.split('');
                target.value = inputValues[0];
            }
            else if ( inputLength > 1 ) {
                const inputValues = target.value.split('');

                inputValues.forEach((value, valueIndex) => {
                    const nextValueIndex = currentIndex + valueIndex;

                    if ( nextValueIndex >= numberCodeInputs.length ) {
                        return;
                    }

                    numberCodeInputs[nextValueIndex].value = value;
                });
                currentIndex += inputValues.length - 2;
            }

            const nextIndex = currentIndex + 1;

            if ( nextIndex < numberCodeInputs.length ) {
                numberCodeInputs[nextIndex].focus();
            }

            // Concatenate all inputs into one string to create the final code
            final_code = '';
            for ( let i = 0; i < numberCodeInputs.length; i++ ) {
                final_code += numberCodeInputs[i].value;
            }
            // Automatically submit if 6 digits entered
            if ( final_code.length === 6 ) {
                $(el_window).find('.email-confirm-btn').prop('disabled', false);
                $(el_window).find('.digit-input').prop('disabled', false);
                $(el_window).find('.email-confirm-btn').trigger('click');
            }
        });

        numberCodeForm.addEventListener('keydown', (e) => {
            const { code, target } = e;

            const currentIndex = Number(target.dataset.numberCodeInput);
            const previousIndex = currentIndex - 1;
            const nextIndex = currentIndex + 1;

            const hasPreviousIndex = previousIndex >= 0;
            const hasNextIndex = nextIndex <= numberCodeInputs.length - 1;

            switch ( code ) {
            case 'ArrowLeft':
            case 'ArrowUp':
                if ( hasPreviousIndex ) {
                    numberCodeInputs[previousIndex].focus();
                }
                e.preventDefault();
                break;

            case 'ArrowRight':
            case 'ArrowDown':
                if ( hasNextIndex ) {
                    numberCodeInputs[nextIndex].focus();
                }
                e.preventDefault();
                break;
            case 'Backspace':
                if ( !e.target.value.length && hasPreviousIndex ) {
                    numberCodeInputs[previousIndex].value = null;
                    numberCodeInputs[previousIndex].focus();
                }
                break;
            default:
                break;
            }
        });
    });
}

def(UIWindowEmailConfirmationRequired, 'ui.UIConfirmEmail');

export default UIWindowEmailConfirmationRequired;