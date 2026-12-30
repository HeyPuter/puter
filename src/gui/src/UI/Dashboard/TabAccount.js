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

import UIWindow from '../UIWindow.js';
import {
    openChangeEmailDialog,
    openChangeLanguageDialog,
    openChangePasswordDialog,
    openChangeUsernameDialog,
    openCreateTokenDialog,
    openDeleteAccountDialog,
    openEditProfileDialog,
} from './UIAccountDialogs.js';
import UIProfilePictureCropModal from './UIProfilePictureCropModal.js';
import UIDashboardDialog from './UIDashboardDialog.js';
import { isOrgSeat, orgSeatTeamName } from './orgSeat.js';
import { createVersionHistoryCard } from './library/versionHistoryCard.js';

let versionHistoryCard;

const TabAccount = {
    id: 'account',
    get label () {
        return i18n('account');
    },
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',

    html () {
        let h = '';
        h += '<div class="dashboard-tab-content">';

        // Profile section header
        h += '<div class="dashboard-section-header">';
        h += `<h2>${ i18n('account') }</h2>`;
        h += `<p>${i18n('account_subtitle')}</p>`;
        h += '</div>';

        // Profile picture card
        h += '<div class="dashboard-card dashboard-profile-card">';
        h += '<div class="dashboard-profile-picture-section">';
        h += `<div class="profile-picture change-profile-picture dashboard-profile-avatar profile-pic" role="button" tabindex="0" aria-label="${i18n('change_profile_picture')}" style="background-image: url('${html_encode(window.user?.profile?.picture ?? window.icons['profile.svg'])}');">`;
        h += '</div>';
        h += '<div class="dashboard-profile-info">';
        h += `<h3 class="username">${html_encode(window.user?.username || i18n('user', [], false))}</h3>`;
        h += `<p>${html_encode(window.user?.email || '')}</p>`;
        h += `<span class="dashboard-profile-hint">${i18n('profile_picture_hint')}</span>`;
        // Shown only while there is a picture to remove.
        h += `<button type="button" class="dashboard-profile-remove-picture" ${window.user?.profile?.picture ? '' : 'hidden'}>${i18n('remove_profile_picture')}</button>`;
        h += '</div>';
        h += '</div>';
        h += '</div>';

        // Account settings cards
        h += '<div class="dashboard-settings-grid">';

        // Display name and bio card
        h += '<div class="dashboard-card dashboard-settings-card">';
        h += '<div class="dashboard-settings-card-content">';
        h += '<div class="dashboard-settings-card-icon">';
        h += '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="5" width="20" height="14" rx="2"/><circle cx="8" cy="12" r="2"/><path d="M14 10h4M14 14h4"/></svg>';
        h += '</div>';
        h += '<div class="dashboard-settings-card-info">';
        h += `<strong>${i18n('profile')}</strong>`;
        h += `<span class="dashboard-profile-display-name">${html_encode(window.user?.profile?.displayName || i18n('profile_empty', [], false))}</span>`;
        h += '</div>';
        h += '</div>';
        h += `<button class="button edit-profile">${i18n('edit_profile')}</button>`;
        h += '</div>';

        // Username card
        h += '<div class="dashboard-card dashboard-settings-card">';
        h += '<div class="dashboard-settings-card-content">';
        h += '<div class="dashboard-settings-card-icon">';
        h += '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
        h += '</div>';
        h += '<div class="dashboard-settings-card-info">';
        h += `<strong>${i18n('username')}</strong>`;
        h += `<span class="username">${html_encode(window.user.username)}</span>`;
        h += '</div>';
        h += '</div>';
        // A seat's name and address are the team's; the console and audit
        // log key on the name, and admin-issued credentials go to the address.
        const setByTeamNote = () => {
            const team = orgSeatTeamName(window.user);
            return `<span class="dashboard-settings-card-note">${
                team
                    ? i18n('username_set_by_team', { team })
                    : i18n('username_set_by_team_generic')
            }</span>`;
        };
        if ( isOrgSeat(window.user) ) {
            h += setByTeamNote();
        } else if ( ! window.user.is_temp ) {
            // A temporary account can't change it until it is saved.
            h += `<button class="button change-username">${i18n('change_username')}</button>`;
        }
        h += '</div>';

        // Password card (only for non-temp users)
        if ( ! window.user.is_temp ) {
            h += '<div class="dashboard-card dashboard-settings-card">';
            h += '<div class="dashboard-settings-card-content">';
            h += '<div class="dashboard-settings-card-icon">';
            h += '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
            h += '</div>';
            h += '<div class="dashboard-settings-card-info">';
            h += `<strong>${i18n('password')}</strong>`;
            h += '<span>••••••••</span>';
            h += '</div>';
            h += '</div>';
            h += `<button class="button change-password">${i18n('change_password')}</button>`;
            h += '</div>';
        }

        // Email card (only if email exists)
        if ( window.user.email ) {
            h += '<div class="dashboard-card dashboard-settings-card">';
            h += '<div class="dashboard-settings-card-content">';
            h += '<div class="dashboard-settings-card-icon">';
            h += '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>';
            h += '</div>';
            h += '<div class="dashboard-settings-card-info">';
            h += `<strong>${i18n('email')}</strong>`;
            h += `<span class="user-email">${html_encode(window.user.email)}</span>`;
            h += '</div>';
            h += '</div>';
            h += isOrgSeat(window.user)
                ? setByTeamNote()
                : `<button class="button change-email">${i18n('change_email')}</button>`;
            h += '</div>';

            // Email notifications card
            const notificationsOn = window.user.email_notifications !== false;
            h += '<div class="dashboard-card dashboard-settings-card">';
            h += '<div class="dashboard-settings-card-content">';
            h += '<div class="dashboard-settings-card-icon">';
            h += '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
            h += '</div>';
            h += '<div class="dashboard-settings-card-info">';
            h += `<strong>${i18n('email_notifications')}</strong>`;
            h += `<span>${i18n('email_notifications_description')}</span>`;
            h += '</div>';
            h += '</div>';
            h += '<label class="dashboard-switch">';
            h += `<input type="checkbox" class="toggle-email-notifications"${notificationsOn ? ' checked' : ''} aria-label="${html_encode(i18n('email_notifications', [], false))}">`;
            h += '<span class="dashboard-switch-slider"></span>';
            h += '</label>';
            h += '</div>';
        }

        // Filled once the setting is loaded. A temporary account can't change it.
        if ( ! window.user.is_temp ) {
            h += '<div class="dashboard-card dashboard-settings-card version-history-card" hidden></div>';
        }

        // Language card
        const language = window.listSupportedLanguages().find((lang) => lang.code === window.locale);
        h += '<div class="dashboard-card dashboard-settings-card">';
        h += '<div class="dashboard-settings-card-content">';
        h += '<div class="dashboard-settings-card-icon">';
        h += '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';
        h += '</div>';
        h += '<div class="dashboard-settings-card-info">';
        h += `<strong>${i18n('language')}</strong>`;
        h += `<span>${html_encode(language?.name ?? window.locale)}</span>`;
        h += '</div>';
        h += '</div>';
        h += `<button class="button change-language">${i18n('change_language')}</button>`;
        h += '</div>';

        // API token card
        h += '<div class="dashboard-card dashboard-settings-card">';
        h += '<div class="dashboard-settings-card-content">';
        h += '<div class="dashboard-settings-card-icon">';
        h += '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>';
        h += '</div>';
        // "Verify your email" is a dead end for an account with none.
        const tokenHint = window.user?.email_confirmed
            ? null
            : window.user?.email
                ? i18n('verify_email_to_create_token')
                : i18n('email_needed_to_create_token');
        h += '<div class="dashboard-settings-card-info">';
        h += `<strong>${i18n('api_token')}</strong>`;
        // Why the button is off, where keyboard, touch and screen reader
        // users can read it too, not only in a hover tooltip.
        h += `<span>${tokenHint ?? i18n('api_token_description')}</span>`;
        h += '</div>';
        h += '</div>';
        if ( ! tokenHint ) {
            h += `<button class="button copy-auth-token">${i18n('create_token')}</button>`;
        } else {
            // Disabled buttons have `pointer-events: none`, so the tooltip
            // lives on a wrapping span that still receives hover.
            h += `<span title="${tokenHint}" style="cursor: not-allowed;">`;
            h += `<button class="button copy-auth-token" disabled>${i18n('create_token')}</button>`;
            h += '</span>';
        }
        h += '</div>';

        // Danger zone. A seat has none: the team owns the account.
        if ( ! isOrgSeat(window.user) ) {
            h += '<div class="dashboard-danger-zone">';
            h += '<div class="dashboard-card dashboard-danger-card">';
            h += '<div class="dashboard-danger-card-content">';
            h += '<div class="dashboard-danger-card-info">';
            h += `<strong>${i18n('delete_account')}</strong>`;
            h += `<span>${i18n('delete_account_description')}</span>`;
            h += '</div>';
            h += '</div>';
            h += `<button class="button button-danger delete-account">${i18n('delete_account')}</button>`;
            h += '</div>';
            h += '</div>';
        }

        h += '</div>'; // end settings-grid

        h += '</div>'; // end dashboard-tab-content
        return h;
    },

    init ($el_window) {
        // Each dialog mounts over the dashboard and hands focus back to its button.
        const dialogOptions = (button) => ({ $container: $el_window, returnFocusTo: button });
        const historyCard = $el_window.find('.dashboard-section-account .version-history-card')[0];
        versionHistoryCard = historyCard && createVersionHistoryCard(historyCard, { $container: $el_window });
        $el_window.find('.dashboard-section-account .edit-profile').on('click', function () {
            openEditProfileDialog({
                ...dialogOptions(this),
                onSave: (profile) => {
                    $el_window.find('.dashboard-section-account .dashboard-profile-display-name')
                        .text(profile.displayName || i18n('profile_empty', [], false));
                },
            });
        });
        $el_window.find('.dashboard-section-account .change-password').on('click', function () {
            openChangePasswordDialog(dialogOptions(this));
        });
        $el_window.find('.dashboard-section-account .change-username').on('click', function () {
            openChangeUsernameDialog(dialogOptions(this));
        });
        $el_window.find('.dashboard-section-account .change-email').on('click', function () {
            openChangeEmailDialog(dialogOptions(this));
        });
        $el_window.find('.dashboard-section-account .change-language').on('click', function () {
            openChangeLanguageDialog(dialogOptions(this));
        });
        // Held off while a save is in flight without `disabled`, which would
        // drop keyboard focus to <body>.
        let savingEmailNotifications = false;
        $el_window.find('.dashboard-section-account .toggle-email-notifications').on('click', function (e) {
            if ( savingEmailNotifications ) e.preventDefault();
        }).on('change', async function () {
            const $toggle = $(this);
            const $label = $toggle.closest('.dashboard-switch');
            const enabled = $toggle.is(':checked');
            savingEmailNotifications = true;
            $toggle.attr('aria-disabled', 'true');
            $label.addClass('dashboard-switch-pending');
            let saved = false;
            try {
                const resp = await fetch(`${window.api_origin}/auth/email-notifications`, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${puter.authToken}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ enabled }),
                });
                saved = resp.ok;
            } catch {
                // Reported below like a refused request.
            }
            savingEmailNotifications = false;
            $toggle.removeAttr('aria-disabled');
            $label.removeClass('dashboard-switch-pending');
            if ( ! saved ) {
                $toggle.prop('checked', ! enabled);
                UIDashboardDialog({
                    message: i18n('email_notifications_save_failed'),
                    tone: 'error',
                    ...dialogOptions(this),
                });
                return;
            }
            if ( window.user ) window.user.email_notifications = enabled;
        });
        $el_window.find('.dashboard-section-account .copy-auth-token').on('click', function () {
            openCreateTokenDialog({ ...dialogOptions(this), $sessionsParent: $el_window });
        });
        $el_window.find('.dashboard-section-account .delete-account').on('click', function () {
            openDeleteAccountDialog(dialogOptions(this));
        });
        $el_window.find('.dashboard-section-account .change-profile-picture').on('keydown', function (e) {
            if ( e.key !== 'Enter' && e.key !== ' ' ) return;
            e.preventDefault();
            $(this).trigger('click');
        });
        $el_window.find('.dashboard-section-account .change-profile-picture').on('click', async function (e) {
            // Other pickers (e.g. a web link's Change Icon in the Files tab)
            // also report to this window, so only listen while ours is open.
            $el_window.off('file_opened', onAvatarPicked).on('file_opened', onAvatarPicked);
            UIWindow({
                path: `/${ window.user.username }/Desktop`,
                // this is the uuid of the window to which this dialog will return
                parent_uuid: $el_window.attr('data-element_uuid'),
                allowed_file_types: ['.png', '.jpg', '.jpeg'],
                show_maximize_button: false,
                show_minimize_button: false,
                title: i18n('window_title_open', [], false),
                is_dir: true,
                is_openFileDialog: true,
                selectable_body: false,
                backdrop: true,
                close_on_backdrop_click: true,
                parent_center: true,
                stay_on_top: true,
                on_close: () => $el_window.off('file_opened', onAvatarPicked),
            });
        });
        // Every avatar on the page (matches helpers.js session refresh); null
        // falls back to the default.
        function showProfilePicture (picture) {
            const url = picture ?? window.icons['profile.svg'];
            $('.profile-pic').css('background-image', `url(${ html_encode(url) })`);
        }
        // A save started after another one owns the avatar and the hint; the
        // earlier one's answer must not put its picture (or a failure) back.
        let avatar_save_seq = 0;
        function onAvatarPicked (e) {
            $el_window.off('file_opened', onAvatarPicked);
            const selectedFile = Array.isArray(e.detail) ? e.detail[0] : e.detail;
            if ( ! selectedFile?.path ) return;
            // Let the user frame the photo before it becomes the avatar.
            UIProfilePictureCropModal({
                picture: puter.fs.read(selectedFile.path),
                $container: $el_window,
                returnFocusTo: $el_window.find('.dashboard-section-account .change-profile-picture').get(0),
                onSave: async (dataUrl) => {
                    const seq = ++avatar_save_seq;
                    const previous = window.user?.profile?.picture ?? null;
                    const $remove = $el_window.find('.dashboard-section-account .dashboard-profile-remove-picture');
                    const $hint = $el_window.find('.dashboard-section-account .dashboard-profile-hint');
                    // Shown at once; Remove waits so it can't race the upload.
                    showProfilePicture(dataUrl);
                    $remove.prop('hidden', false).prop('disabled', true);
                    // update_profile resolves with no profile when the request failed.
                    const profile = await update_profile(window.user.username, { picture: dataUrl });
                    if ( seq !== avatar_save_seq ) return;
                    $remove.prop('disabled', false);
                    if ( ! profile ) {
                        showProfilePicture(previous);
                        $remove.prop('hidden', ! previous);
                        $hint.text(i18n('profile_picture_save_failed', [], false));
                        return;
                    }
                    $hint.text(i18n('profile_picture_hint', [], false));
                },
            });
        }
        $el_window.find('.dashboard-section-account .dashboard-profile-remove-picture').on('click', async function () {
            const $btn = $(this);
            const $hint = $el_window.find('.dashboard-section-account .dashboard-profile-hint');
            $btn.prop('disabled', true);
            // A picture saved meanwhile is newer than this removal.
            const seq = ++avatar_save_seq;
            // update_profile resolves with no profile when the request failed.
            const profile = await update_profile(window.user.username, { picture: null });
            if ( seq !== avatar_save_seq ) return;
            $btn.prop('disabled', false);
            if ( ! profile ) {
                $hint.text(i18n('profile_picture_remove_failed', [], false));
                return;
            }
            $hint.text(i18n('profile_picture_hint', [], false));
            showProfilePicture(null);
            $btn.prop('hidden', true);
            $el_window.find('.dashboard-section-account .change-profile-picture').trigger('focus');
        });
    },

    onActivate () {
        versionHistoryCard?.load();
    },
};

export default TabAccount;
