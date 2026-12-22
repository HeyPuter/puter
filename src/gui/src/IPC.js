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

import ensureConfirmedEmail from './helpers/ensureConfirmedEmail.js';
import fetchUrlAsFile from './helpers/fetchUrlAsFile.js';
import createSavePickerAnswer, { signSavedFile } from './helpers/savePickerAnswer.js';
import item_icon from './helpers/itemIcon.js';
import { atPath } from './helpers/pathElements.js';
import socialLink from './helpers/socialLink.js';
import update_mouse_position from './helpers/updateMousePosition.js';
import { replyOrigin } from './helpers/replyOrigin.js';
import path from './lib/path.js';
import UIAlert from './UI/UIAlert.js';
import UIContextMenu from './UI/UIContextMenu.js';
import UIItem from './UI/UIItem.js';
import UIPopover from './UI/UIPopover.js';
import UIPrompt from './UI/UIPrompt.js';
import UIWindow from './UI/UIWindow.js';
import UIWindowAppFeedback from './UI/UIWindowAppFeedback.js';
import UIWindowAttachCustomDomain from './UI/UIWindowAttachCustomDomain.js';
import UIWindowFontPicker from './UI/UIWindowFontPicker.js';
import UIPermissionDialog from './UI/UIPermissionDialog.js';
import UIEnablePushDialog from './UI/UIEnablePushDialog.js';
import UIAuthSignup from './UI/Auth/UIAuthSignup.js';
import UINotification from './UI/UINotification.js';

import { renewGodmodeToken } from './helpers/godmodeTokens.js';
import { askPushPermission } from './helpers/askPushPermission.js';
import { appHoldsPermissions } from './helpers/holdsPermissions.js';
import { appHoldsForPuter, withoutHeldPush } from './helpers/pushApps.js';
import { PUSH_PERMISSION } from './helpers/pushClient.js';
import { ipc_target_window } from './helpers/ipcTargetWindow.js';
import { addItemWatcher } from './helpers/watchItems.js';
import { openVerificationGateWindow } from './helpers/verification_gates.js';
import { PROCESS_IPC_ATTACHED } from './definitions.js';
import TeePromise from './util/TeePromise.js';
import { createFeedbackDialogGuard } from './util/feedbackDialogGuard.js';

window.ipc_handlers = {};

// Re-entry guard for the app-triggered feedback dialog (`showFeedbackDialog`
// handler below): one dialog at a time, and nothing else — reopening is always
// allowed. See feedbackDialogGuard.js.
const feedback_dialog_guard = createFeedbackDialogGuard();
const enable_push_dialog_guard = createFeedbackDialogGuard();
// Same one-at-a-time rule for the custom domain dialog.
const custom_domain_dialog_guard = createFeedbackDialogGuard();

/**
 * In Puter, apps are loaded in iframes and communicate with the graphical user interface (GUI), and each other, using the postMessage API.
 * The following sets up an Inter-Process Messaging System between apps and the GUI that enables communication
 * for various tasks such as displaying alerts, prompts, managing windows, handling file operations, and more.
 *
 * The system listens for 'message' events on the window object, handling different types of messages from the app (which is loaded in an iframe),
 * such as ALERT, createWindow, showOpenFilePicker, ...
 * Each message handler performs specific actions, including creating UI windows, handling file saves and reads, and responding to user interactions.
 *
 * Precautions are taken to ensure proper usage of appInstanceIDs and other sensitive information.
 */
const ipc_listener = async (event, handled) => {
    const app_env = event.data?.env ?? 'app';

    // Only process messages from apps
    if ( app_env !== 'app' )
    {
        return handled.resolve(false);
    }

    // --------------------------------------------------------
    // A response to a GUI message received from the app.
    // --------------------------------------------------------
    if ( typeof event.data.original_msg_id !== 'undefined' && typeof window.appCallbackFunctions[event.data.original_msg_id] !== 'undefined' ) {
        // Execute callback
        window.appCallbackFunctions[event.data.original_msg_id](event.data);
        // Remove this callback function since it won't be needed again
        delete window.appCallbackFunctions[event.data.original_msg_id];

        // Done
        return handled.resolve(false);
    }

    // --------------------------------------------------------
    // Message from apps
    // --------------------------------------------------------

    // `data` and `msg` are required
    if ( !event.data || !event.data.msg ) {
        return handled.resolve(false);
    }

    // `appInstanceID` is required
    if ( ! event.data.appInstanceID ) {
        console.error('appInstanceID is needed');
        return handled.resolve(false);
    } else if ( ! window.app_instance_ids.has(event.data.appInstanceID) ) {
        console.error('appInstanceID is invalid');
        return handled.resolve(false);
    }

    // The sender must be the iframe that owns this appInstanceID — instance
    // IDs are disclosed to other apps (e.g. via `messageToApp`), so knowing
    // one must not be enough to act as that app.
    const owner_iframe = window.iframe_for_app_instance(event.data.appInstanceID);
    if ( ! owner_iframe || event.source !== owner_iframe.contentWindow ) {
        console.error('appInstanceID does not match message source');
        return handled.resolve(false);
    }

    handled.resolve(true);

    const $el_parent_window = $(window.window_for_app_instance(event.data.appInstanceID));
    const parent_window_id = $el_parent_window.attr('data-id');
    const $el_parent_disable_mask = $el_parent_window.find('.window-disable-mask');
    const target_iframe = window.iframe_for_app_instance(event.data.appInstanceID);
    const msg_id = event.data.uuid;
    const app_name = $(target_iframe).attr('data-app');
    const app_uuid = $el_parent_window.attr('data-app_uuid');

    // New IPC handlers should be registered here.
    // Do this by calling `register_ipc_handler` of IPCService.
    if ( window.ipc_handlers.hasOwnProperty(event.data.msg) ) {
        const services = globalThis.services;
        const svc_process = services.get('process');

        // Add version info to old puter.js messages
        // (and coerce them into the format of new ones)
        if ( event.data.$ === undefined ) {
            event.data.$ = 'puter-ipc';
            event.data.v = 1;
            event.data.parameters = { ...event.data };
            delete event.data.parameters.msg;
            delete event.data.parameters.appInstanceId;
            delete event.data.parameters.env;
            delete event.data.parameters.uuid;
        }

        // The IPC context contains information about the call
        const iframe = window.iframe_for_app_instance(event.data.appInstanceID);
        const process = svc_process.get_by_uuid(event.data.appInstanceID);
        const ipc_context = {
            caller: {
                process: process,
                // The frame's origin as it is now (the message's), for
                // handlers that must know who they are acting for.
                origin: event.origin,
                app: {
                    appInstanceID: event.data.appInstanceID,
                    iframe,
                    window: $el_parent_window,
                },
            },
        };

        // Registered IPC handlers are an object with a `handle()`
        // method. We call it "spec" here, meaning specification.
        const spec = window.ipc_handlers[event.data.msg];
        let retval;
        try {
            retval = await spec.handler(event.data.parameters, { msg_id, ipc_context });
        } catch ( e ) {
            console.error(`IPC handler ${event.data.msg} failed`, e);
            // Generic on purpose: the error text stays out of the app.
            retval = {
                $: 'puter-ipc-error',
                error: { code: 'ipc_handler_failed', message: 'The request could not be completed.' },
            };
        }
        puter.util.rpc.send(iframe.contentWindow, msg_id, retval);

        return;
    }

    // --------------------------------------------------------
    // Dispatch custom event so that extensions can listen to it
    // --------------------------------------------------------
    window.dispatchEvent(new CustomEvent('ipc:message', { detail: event.data }));

    // todo validate all event.data stuff coming from the client (e.g. event.data.message, .msg, ...)
    //-------------------------------------------------
    // READY
    //-------------------------------------------------
    if ( event.data.msg === 'READY' ) {
        const services = globalThis.services;
        const svc_process = services.get('process');
        const process = svc_process.get_by_uuid(event.data.appInstanceID);

        process.ipc_status = PROCESS_IPC_ATTACHED;
    }
    //-------------------------------------------------
    // windowFocused
    //-------------------------------------------------
    if ( event.data.msg === 'windowFocused' ) {
        // TODO: Respond to this
    }
    //--------------------------------------------------------
    // requestEmailConfirmation
    //--------------------------------------------------------
    else if ( event.data.msg === 'requestEmailConfirmation' ) {
        // Above the app's window, which stays on top in the dashboard.
        const confirmed = await ensureConfirmedEmail(i18n('save_account_to_proceed'), { stay_on_top: true });
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
            msg: 'requestEmailConfirmationResponded',
            response: confirmed,
        }, '*');
    }
    //--------------------------------------------------------
    // reauth_required
    //--------------------------------------------------------
    else if ( event.data.msg === 'reauth_required' ) {
        // A godmode app's token stopped working; it waits for one that does.
        // Other apps are left alone, so revoking them sticks.
        await renewGodmodeToken(event.data.appInstanceID, { origin: event.origin });
    }
    //--------------------------------------------------------
    // requestVerificationGate
    //--------------------------------------------------------
    else if ( event.data.msg === 'requestVerificationGate' ) {
        // Raised by puter.js when a request hit a 403 account-verification
        // gate. The cached user object may not know about a gate applied
        // mid-session (or one cleared in another tab), so refresh it before
        // deciding; if the gate is off after the refresh, respond success so
        // the app replays its request.
        // Mirrors the server's assertVerifiedAccount conditions.
        const gate_flags = {
            email_confirmation_required: (user) => user?.requires_email_confirmation && !user?.email_confirmed,
            phone_verification_required: (user) => user?.requires_phone_verification,
            card_verification_required: (user) => user?.requires_card_verification,
            two_factor_required: (user) => user?.requires2faSetup,
        };
        const gate_is_on = gate_flags[event.data.code];
        let response = true;
        if ( Array.isArray(event.data.factors) ) {
            // A route asked for a verified factor. The account flags say
            // nothing about that; the server already did.
            response = await openVerificationGateWindow(event.data.code, {
                factors: event.data.factors,
            });
        } else if ( gate_is_on ) {
            try {
                await window.refresh_user_data(window.auth_token);
            } catch (e) {
                // Stale data is still decidable; the gate window can handle it.
            }
            if ( gate_is_on(window.user) ) {
                response = await openVerificationGateWindow(event.data.code);
            }
        }
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
            msg: 'requestVerificationGateResponded',
            response,
        }, '*');
    }
    //--------------------------------------------------------
    // ALERT
    //--------------------------------------------------------
    else if ( event.data.msg === 'ALERT' && event.data.message !== undefined ) {
        const alert_resp = await UIAlert({
            message: event.data.message,
            buttons: event.data.buttons,
            type: event.data.options?.type,
            window_options: {
                parent_uuid: event.data.appInstanceID,
                disable_parent_window: true,
            },
        });

        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
            msg: 'alertResponded',
            response: alert_resp,
        }, '*');
    }
    //--------------------------------------------------------
    // PROMPT
    //--------------------------------------------------------
    else if ( event.data.msg === 'PROMPT' && event.data.message !== undefined ) {
        const prompt_resp = await UIPrompt({
            message: html_encode(event.data.message),
            placeholder: html_encode(event.data.placeholder),
            defaultValue: event.data.options?.defaultValue,
            window_options: {
                parent_uuid: event.data.appInstanceID,
                disable_parent_window: true,
            },
        });

        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
            msg: 'promptResponded',
            response: prompt_resp,
        }, '*');
    }
    //--------------------------------------------------------
    // showNotification
    //--------------------------------------------------------
    else if ( event.data.msg === 'showNotification' ) {
        const options = event.data.options ?? {};
        const notification_uid = options.uid ?? `app-${app_uuid}-${msg_id}`;
        let icon = window.icons['bell.svg'];
        let round_icon = false;

        if ( typeof options.icon === 'string' && options.icon.length > 0 ) {
            icon = window.icons[options.icon] ?? options.icon;
        }

        if ( options.round_icon ) {
            round_icon = true;
        }

        UINotification({
            title: options.title ?? app_name ?? 'Notification',
            text: options.text ?? '',
            icon,
            round_icon,
            uid: notification_uid,
            value: options.value,
        });

        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
            msg: 'notificationShown',
            uid: notification_uid,
        }, '*');
    }
    //--------------------------------------------------------
    // getLanguage
    //--------------------------------------------------------
    else if ( event.data.msg === 'getLanguage' ) {
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
            msg: 'languageReceived',
            language: window.locale || 'en',
        }, '*');
    }
    //--------------------------------------------------------
    // getInstancesOpen
    //--------------------------------------------------------
    else if ( event.data.msg === 'getInstancesOpen' ) {
        // count open windows of this app
        let instances_open = $(`.window-app[data-app_uuid="${app_uuid}"]`).length;

        // send number of open instances of this app
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
            msg: 'instancesOpenSucceeded',
            instancesOpen: instances_open,
        }, '*');
    }
    //--------------------------------------------------------
    // socialShare
    //--------------------------------------------------------
    else if ( event.data.msg === 'socialShare' && event.data.url !== undefined ) {
        const window_position = $el_parent_window.position();

        // `options` is optional in puter.ui.socialShare().
        if ( typeof event.data.options !== 'object' || event.data.options === null ) {
            event.data.options = {};
        }

        // left position provided
        if ( event.data.options.left !== undefined ) {
            event.data.options.left = Math.abs(event.data.options.left);
            event.data.options.left += window_position.left;
        }
        // left position not provided
        else {
            // use top left of the window
            event.data.options.left = window_position.left;
        }
        if ( event.data.options.top !== undefined ) {
            event.data.options.top = Math.abs(event.data.options.top);
            event.data.options.top += window_position.top + 30;
        } else {
            // use top left of the window
            event.data.options.top = window_position.top + 30;
        }

        // top and left must be numbers
        event.data.options.top = parseFloat(event.data.options.top);
        event.data.options.left = parseFloat(event.data.options.left);

        const social_links = socialLink({ url: event.data.url, title: event.data.message, description: event.data.message });

        let h = '';
        let copy_icon = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-copy" viewBox="0 0 16 16"> <path fill-rule="evenodd" d="M4 2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zm2-1a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1zM2 5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1h1v1a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h1v1z"/> </svg>';

        // create html
        h += '<div style="padding: 10px 10px 2px;">';
        h += '<div style="display:flex;">';
        h += `<input type="text" style="margin-bottom:10px; font-size: 13px;" class="social-url" readonly value="${html_encode(event.data.url)}"/>`;
        h += `<button class="button copy-link" style="white-space:nowrap; text-align:center; white-space: nowrap; text-align: center; padding-left: 10px; padding-right: 10px; height: 33px; box-shadow: none; margin-left: 4px;">${(copy_icon)}</button>`;
        h += '</div>';

        h += `<p style="margin: 0; text-align: center; margin-bottom: 0px; color: #484a57; font-weight: 500; font-size: 14px;">${i18n('share_to')}</p>`;
        h += `<a class="copy-link-social-btn" target="_blank" href="${social_links.twitter}" style=""><svg viewBox="0 0 24 24" aria-hidden="true" style="opacity: 0.7;"><g><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"></path></g></svg></a>`;
        h += `<a class="copy-link-social-btn" target="_blank" href="${social_links.whatsapp}" style=""><img src="${window.icons['logo-whatsapp.svg']}"></a>`;
        h += `<a class="copy-link-social-btn" target="_blank" href="${social_links.facebook}" style=""><img src="${window.icons['logo-facebook.svg']}"></a>`;
        h += `<a class="copy-link-social-btn" target="_blank" href="${social_links.linkedin}" style=""><img src="${window.icons['logo-linkedin.svg']}"></a>`;
        h += `<a class="copy-link-social-btn" target="_blank" href="${social_links.reddit}" style=""><img src="${window.icons['logo-reddit.svg']}"></a>`;
        h += `<a class="copy-link-social-btn" target="_blank" href="${social_links['telegram.me']}" style=""><img src="${window.icons['logo-telegram.svg']}"></a>`;
        h += '</div>';

        let po = await UIPopover({
            content: h,
            // snapToElement: this,
            parent_element: $el_parent_window,
            parent_id: parent_window_id,
            // width: 300,
            height: 100,
            left: event.data.options.left,
            top: event.data.options.top,
            position: 'bottom',
        });

        $(po).find('.copy-link').on('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            const url = $(po).find('.social-url').val();
            navigator.clipboard.writeText(url);
            // set checkmark
            $(po).find('.copy-link').html('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-check2" viewBox="0 0 16 16"> <path d="M13.854 3.646a.5.5 0 0 1 0 .708l-7 7a.5.5 0 0 1-.708 0l-3.5-3.5a.5.5 0 1 1 .708-.708L6.5 10.293l6.646-6.647a.5.5 0 0 1 .708 0"/> </svg>');
            // reset checkmark
            setTimeout(function () {
                $(po).find('.copy-link').html(copy_icon);
            }, 1000);

            return false;
        });

        target_iframe.contentWindow?.postMessage({
            msg: 'socialShareOpened',
            original_msg_id: msg_id,
        }, '*');
    }

    //--------------------------------------------------------
    // env
    //--------------------------------------------------------
    else if ( event.data.msg === 'env' ) {
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
        }, '*');
    }
    //--------------------------------------------------------
    // createWindow
    //--------------------------------------------------------
    else if ( event.data.msg === 'createWindow' ) {
        // todo: validate as many of these as possible
        if ( event.data.options ) {
            const win = await UIWindow({
                title: event.data.options.title,
                disable_parent_window: event.data.options.disable_parent_window,
                width: event.data.options.width,
                height: event.data.options.height,
                is_resizable: event.data.options.is_resizable,
                has_head: event.data.options.has_head,
                center: event.data.options.center,
                iframe_srcdoc: event.data.options.content,
                parent_uuid: event.data.appInstanceID,
            });

            // create safe window object
            const safe_win = {
                id: $(win).attr('data-element_uuid'),
            };

            // send confirmation to requester window
            target_iframe.contentWindow.postMessage({
                original_msg_id: msg_id,
                window: safe_win,
            }, '*');
        }
    }
    //--------------------------------------------------------
    // setItem
    //--------------------------------------------------------
    else if ( event.data.msg === 'setItem' && event.data.key && event.data.value ) {
        // The legacy protocol has no failure reply for these three, and the
        // app-side promise only settles when a message with its id comes back
        // — so a rejected call is answered anyway rather than left hanging
        // forever. Logged here because that is the only place it is visible.
        // These run on the user's session, so without an explicit app namespace
        // they would land in the desktop's own account-wide settings.
        if ( app_uuid ) {
            try {
                await puter.kv.set({
                    key: event.data.key,
                    value: event.data.value,
                    optConfig: { appUuid: app_uuid },
                });
            } catch ( err ) {
                console.warn('kv.setItem failed for app:', err);
            }
        }
        // send confirmation to requester window
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
        }, '*');
    }
    //--------------------------------------------------------
    // getItem
    //--------------------------------------------------------
    else if ( event.data.msg === 'getItem' && event.data.key ) {
        let result = null;
        if ( app_uuid ) {
            try {
                result = await puter.kv.get({
                    key: event.data.key,
                    optConfig: { appUuid: app_uuid },
                });
            } catch ( err ) {
                console.warn('kv.getItem failed for app:', err);
            }
        }
        // send confirmation to requester window
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
            msg: 'getItemSucceeded',
            value: result ?? null,
        }, '*');
    }
    //--------------------------------------------------------
    // removeItem
    //--------------------------------------------------------
    else if ( event.data.msg === 'removeItem' && event.data.key ) {
        if ( app_uuid ) {
            try {
                await puter.kv.del({
                    key: event.data.key,
                    optConfig: { appUuid: app_uuid },
                });
            } catch ( err ) {
                console.warn('kv.removeItem failed for app:', err);
            }
        }
        // send confirmation to requester window
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
        }, '*');
    }
    //--------------------------------------------------------
    // showOpenFilePicker
    //--------------------------------------------------------
    else if ( event.data.msg === 'showOpenFilePicker' ) {
        // Auth
        if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) )
        {
            target_iframe.contentWindow?.postMessage({
                msg: 'fileOpenCancelled',
                original_msg_id: msg_id,
            }, '*');
            return;
        }

        // Disable parent window
        $el_parent_window.addClass('window-disabled');
        $el_parent_disable_mask.show();
        $el_parent_disable_mask.css('z-index', parseInt($el_parent_window.css('z-index')) + 1);
        $(target_iframe).blur();

        // Allowed_file_types
        let allowed_file_types = '';
        if ( event.data.options && event.data.options.accept )
        {
            allowed_file_types = event.data.options.accept;
        }

        // selectable_body
        let is_selectable_body = false;
        if ( event.data.options && event.data.options.multiple && event.data.options.multiple === true )
        {
            is_selectable_body = true;
        }

        // Open dialog
        let path = event.data.options?.path ?? `/${ window.user.username }/Desktop`;
        if ( (`${path}`).toLowerCase().startsWith('%appdata%') ) {
            path = path.slice('%appdata%'.length);
            if ( path !== '' && !path.startsWith('/') ) path = `/${ path}`;
            path = `/${ window.user.username }/AppData/${ app_uuid }${path}`;
        }
        UIWindow({
            allowed_file_types: allowed_file_types,
            path,
            // this is the uuid of the window to which this dialog will return
            parent_uuid: event.data.appInstanceID,
            parent_origin: event.origin,
            onDialogCancel: () => {
                target_iframe.contentWindow.postMessage({
                    msg: 'fileOpenCancelled',
                    original_msg_id: msg_id,
                }, '*');
            },
            show_maximize_button: false,
            show_minimize_button: false,
            title: 'Open',
            is_dir: true,
            is_openFileDialog: true,
            selectable_body: is_selectable_body,
            iframe_msg_uid: msg_id,
            initiating_app_uuid: app_uuid,
            center: true,
        });
    }
    //--------------------------------------------------------
    // mouseClicked
    //--------------------------------------------------------
    else if ( event.data.msg === 'mouseClicked' ) {
        // close all popovers whose parent_id is parent_window_id
        $(`.popover[data-parent_id="${parent_window_id}"]`).remove();
    }
    //--------------------------------------------------------
    // showDirectoryPicker
    //--------------------------------------------------------
    else if ( event.data.msg === 'showDirectoryPicker' ) {
        // Auth
        if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) )
        {
            target_iframe.contentWindow?.postMessage({
                msg: 'directoryOpenCancelled',
                original_msg_id: msg_id,
            }, '*');
            return;
        }

        // Disable parent window
        $el_parent_window.addClass('window-disabled');
        $el_parent_disable_mask.show();
        $el_parent_disable_mask.css('z-index', parseInt($el_parent_window.css('z-index')) + 1);
        $(target_iframe).blur();

        // allowed_file_types
        let allowed_file_types = '';
        if ( event.data.options && event.data.options.accept )
        {
            allowed_file_types = event.data.options.accept;
        }

        // selectable_body
        let is_selectable_body = false;
        if ( event.data.options && event.data.options.multiple && event.data.options.multiple === true )
        {
            is_selectable_body = true;
        }

        // open dialog
        UIWindow({
            path: `/${ window.user.username }/Desktop`,
            // this is the uuid of the window to which this dialog will return
            parent_uuid: event.data.appInstanceID,
            parent_origin: event.origin,
            onDialogCancel: () => {
                target_iframe.contentWindow.postMessage({
                    msg: 'directoryOpenCancelled',
                    original_msg_id: msg_id,
                }, '*');
            },
            show_maximize_button: false,
            show_minimize_button: false,
            title: 'Open',
            is_dir: true,
            is_directoryPicker: true,
            selectable_body: is_selectable_body,
            iframe_msg_uid: msg_id,
            center: true,
            initiating_app_uuid: app_uuid,
        });
    }
    //--------------------------------------------------------
    // setWindowTitle
    //--------------------------------------------------------
    else if ( event.data.msg === 'setWindowTitle' && event.data.new_title !== undefined ) {
        const el_window = ipc_target_window(event.data.appInstanceID, event.data.window_id);

        // window not found
        if ( !el_window || el_window.length === 0 )
        {
            return;
        }

        // set window title (headless dashboard windows show it in the
        // control drawer's tray instead of a head)
        $(el_window).find('.window-head-title').html(html_encode(event.data.new_title));
        $(el_window).find('.dashboard-app-drawer-title').text(event.data.new_title);
        // In dashboard mode the app's title is also the browser-tab title,
        // and data-name is what a restore re-applies (see showWindow's
        // push) — keep both fresh. The tab title only changes while this
        // window's app actually owns the URL.
        if ( window.is_dashboard_mode ) {
            $(el_window).attr('data-name', event.data.new_title);
            const app = $(el_window).attr('data-app');
            if ( app && window.location.pathname === `/app/${encodeURIComponent(app)}` ) {
                document.title = event.data.new_title;
            }
        }
        // send confirmation to requester window
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
        }, '*');
    }
    //--------------------------------------------------------
    // showWindow
    //--------------------------------------------------------
    else if ( event.data.msg === 'showWindow' ) {
        let el_window;
        // show the app window
        el_window = window.window_for_app_instance(event.data.appInstanceID);

        // show the window
        $(el_window).makeWindowVisible();
    }
    //--------------------------------------------------------
    // hideWindow
    //--------------------------------------------------------
    else if ( event.data.msg === 'hideWindow' ) {
        let el_window;
        // hide the app window
        el_window = window.window_for_app_instance(event.data.appInstanceID);

        // hide the window
        $(el_window).makeWindowInvisible();
    }
    //--------------------------------------------------------
    // mouseMoved
    //--------------------------------------------------------
    else if ( event.data.msg === 'mouseMoved' ) {
        // Auth
        if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) )
        {
            return;
        }

        // get x and y and sanitize
        let x = parseInt(event.data.x);
        let y = parseInt(event.data.y);

        // get parent window
        const el_window = window.window_for_app_instance(event.data.appInstanceID);

        // get window position
        const window_position = $(el_window).position();

        // does this window have a menubar?
        const $menubar = $(el_window).find('.window-menubar');
        if ( $menubar.length > 0 ) {
            y += $menubar.height();
        }

        // does this window have a head?
        const $head = $(el_window).find('.window-head');
        if ( $head.length > 0 && $head.css('display') !== 'none' ) {
            y += $head.height();
        }

        // update mouse position
        update_mouse_position(x + window_position.left, y + window_position.top);
    }
    //--------------------------------------------------------
    // contextMenu
    //--------------------------------------------------------
    else if ( event.data.msg === 'contextMenu' ) {
        // Auth
        if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) )
        {
            return;
        }

        const hydrator = puter.util.rpc.getHydrator({
            target: target_iframe.contentWindow,
        });
        let value = hydrator.hydrate(event.data.value);

        // get parent window
        const el_window = window.window_for_app_instance(event.data.appInstanceID);

        let items = value.items ?? [];
        const sanitize_items = items => {
            return items.map(item => {
                // make sure item.icon and item.icon_active are valid base64 strings
                if ( item.icon && !item.icon.startsWith('data:image') ) {
                    item.icon = undefined;
                }
                if ( item.icon_active && !item.icon_active.startsWith('data:image') ) {
                    item.icon_active = undefined;
                }
                // Check if the item is just '-'
                if ( item === '-' ) {
                    return '-';
                }
                // Otherwise, proceed as before
                return {
                    html: html_encode(item.label),
                    icon: item.icon ? `<img style="width: 15px; height: 15px; position: absolute; top: 4px; left: 6px;" src="${html_encode(item.icon)}" />` : undefined,
                    icon_active: item.icon_active ? `<img style="width: 15px; height: 15px; position: absolute; top: 4px; left: 6px;" src="${html_encode(item.icon_active)}" />` : undefined,
                    disabled: item.disabled,
                    onClick: () => {
                        if ( item.action !== undefined ) {
                            item.action();
                        }
                        // focus the window
                        $(el_window).focusWindow();
                    },
                    items: item.items ? sanitize_items(item.items) : undefined,
                };
            });
        };

        items = sanitize_items(items);

        // Open context menu
        UIContextMenu({
            items: items,
        });

        $(target_iframe).get(0).focus({ preventScroll: true });
    }
    // --------------------------------------------------------
    // disableMenuItem
    // --------------------------------------------------------
    else if ( event.data.msg === 'disableMenuItem' ) {
        set_menu_item_prop(window.menubars[event.data.appInstanceID], event.data.value.id, 'disabled', true);
    }
    // --------------------------------------------------------
    // enableMenuItem
    // --------------------------------------------------------
    else if ( event.data.msg === 'enableMenuItem' ) {
        set_menu_item_prop(window.menubars[event.data.appInstanceID], event.data.value.id, 'disabled', false);
    }
    //--------------------------------------------------------
    // setMenuItemIcon
    //--------------------------------------------------------
    else if ( event.data.msg === 'setMenuItemIcon' ) {
        set_menu_item_prop(window.menubars[event.data.appInstanceID], event.data.value.id, 'icon', event.data.value.icon);
    }
    //--------------------------------------------------------
    // setMenuItemIconActive
    //--------------------------------------------------------
    else if ( event.data.msg === 'setMenuItemIconActive' ) {
        set_menu_item_prop(window.menubars[event.data.appInstanceID], event.data.value.id, 'icon_active', event.data.value.icon_active);
    }
    //--------------------------------------------------------
    // setMenuItemChecked
    //--------------------------------------------------------
    else if ( event.data.msg === 'setMenuItemChecked' ) {
        set_menu_item_prop(window.menubars[event.data.appInstanceID], event.data.value.id, 'checked', event.data.value.checked);
    }
    //--------------------------------------------------------
    // setMenubar
    //--------------------------------------------------------
    else if ( event.data.msg === 'setMenubar' ) {
        const el_window = window.window_for_app_instance(event.data.appInstanceID);

        const hydrator = puter.util.rpc.getHydrator({
            target: target_iframe.contentWindow,
        });
        const value = hydrator.hydrate(event.data.value);

        // Show menubar
        let $menubar;
        $menubar = $(el_window).find('.window-menubar');
        // add window-with-menubar class to the window
        $(el_window).addClass('window-with-menubar');

        $menubar.css('display', 'flex');

        // disable system context menu; namespaced so repeat calls bind it once
        $menubar.off('contextmenu.setMenubar').on('contextmenu.setMenubar', (e) => {
            e.preventDefault();
        });

        // empty menubar
        $menubar.empty();

        // Each call replaces the app's menubar.
        window.menubars[event.data.appInstanceID] = value.items;

        const sanitize_items = items => {
            return items.map(item => {
                // Check if the item is just '-'
                if ( item === '-' ) {
                    return '-';
                }
                // Otherwise, proceed as before
                return {
                    html: html_encode(item.label),
                    disabled: item.disabled,
                    checked: item.checked,
                    icon: item.icon ? `<img style="width: 15px; height: 15px; position: absolute; top: 4px; left: 6px;" src="${html_encode(item.icon)}" />` : undefined,
                    icon_active: item.icon_active ? `<img style="width: 15px; height: 15px; position: absolute; top: 4px; left: 6px;" src="${html_encode(item.icon_active)}" />` : undefined,
                    action: item.action,
                    items: item.items ? sanitize_items(item.items) : undefined,
                };
            });
        };

        // This array will store the menubar button elements
        const menubar_buttons = [];

        // Add menubar items
        let current = null;
        let current_i = null;
        let state_open = false;
        const open_menu = ({ i, pos, parent_element, items }) => {
            let delay = true;
            if ( state_open ) {
                // if already open, keep it open
                if ( current_i === i ) return;

                delay = false;
                current && current.cancel({ meta: 'menubar', fade: false });
            }

            // Close all other context menus
            $('.context-menu').remove();

            // Set this menubar button as active
            menubar_buttons.forEach(el => el.removeClass('active'));
            menubar_buttons[i].addClass('active');

            // Open the context menu
            const ctxMenu = UIContextMenu({
                delay: delay,
                parent_element: parent_element,
                position: { top: pos.top + 30, left: pos.left },
                css: {
                    'box-shadow': '0px 2px 6px #00000059',
                },
                items: sanitize_items(items),
            });

            state_open = true;
            current = ctxMenu;
            current_i = i;

            ctxMenu.onClose = (cancel_options) => {
                if ( cancel_options?.meta === 'menubar' ) return;
                menubar_buttons.forEach(el => el.removeClass('active'));
                ctxMenu.onClose = null;
                current_i = null;
                current = null;
                state_open = false;
            };
        };
        const add_items = (parent, items) => {
            for ( let i = 0; i < items.length; i++ ) {
                const I = i;
                const item = items[i];
                const label = html_encode(item.label);
                const el_item = $(`<div class="window-menubar-item"><span>${label}</span></div>`);
                const parent_element = el_item.get(0);

                el_item.on('mousedown', (e) => {
                    // check if it has has-open-context-menu class
                    if ( el_item.hasClass('has-open-contextmenu') ) {
                        return;
                    }
                    if ( state_open ) {
                        state_open = false;
                        current && current.cancel({ meta: 'menubar' });
                        current_i = null;
                        current = null;
                    }
                    if ( item.items ) {
                        const pos = el_item[0].getBoundingClientRect();
                        open_menu({
                            i,
                            pos,
                            parent_element,
                            items: item.items,
                        });
                        $(el_window).focusWindow(e);
                        e.stopPropagation();
                        e.preventDefault();
                        return;
                    }
                });

                // Clicking an item with an action will trigger that action
                el_item.on('click', () => {
                    if ( item.action ) {
                        item.action();
                    }
                });

                el_item.on('mouseover', () => {
                    if ( ! state_open ) return;
                    if ( ! item.items ) return;

                    const pos = el_item[0].getBoundingClientRect();
                    open_menu({
                        i,
                        pos,
                        parent_element,
                        items: item.items,
                    });
                });
                $menubar.append(el_item);
                menubar_buttons.push(el_item);
            }
        };
        add_items($menubar, window.menubars[event.data.appInstanceID]);
    }
    //--------------------------------------------------------
    // setWindowWidth
    //--------------------------------------------------------
    else if ( event.data.msg === 'setWindowWidth' && event.data.width !== undefined ) {
        const el_window = ipc_target_window(event.data.appInstanceID, event.data.window_id);

        // window not found
        if ( !el_window || el_window.length === 0 )
        {
            return;
        }

        event.data.width = parseFloat(event.data.width);
        // must be at least 200
        if ( event.data.width < 200 )
        {
            event.data.width = 200;
        }
        // set window width
        $(el_window).css('width', event.data.width);
        // send confirmation to requester window
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
        }, '*');
    }
    //--------------------------------------------------------
    // setWindowHeight
    //--------------------------------------------------------
    else if ( event.data.msg === 'setWindowHeight' && event.data.height !== undefined ) {
        const el_window = ipc_target_window(event.data.appInstanceID, event.data.window_id);

        // window not found
        if ( !el_window || el_window.length === 0 )
        {
            return;
        }

        event.data.height = parseFloat(event.data.height);
        // must be at least 200
        if ( event.data.height < 200 )
        {
            event.data.height = 200;
        }

        // convert to number and set
        $(el_window).css('height', event.data.height);

        // send confirmation to requester window
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
        }, '*');
    }
    //--------------------------------------------------------
    // setWindowSize
    //--------------------------------------------------------
    else if ( event.data.msg === 'setWindowSize' && (event.data.width !== undefined || event.data.height !== undefined) ) {
        const el_window = ipc_target_window(event.data.appInstanceID, event.data.window_id);

        // window not found
        if ( !el_window || el_window.length === 0 )
        {
            return;
        }

        // convert to number and set
        if ( event.data.width !== undefined ) {
            event.data.width = parseFloat(event.data.width);
            // must be at least 200
            if ( event.data.width < 200 )
            {
                event.data.width = 200;
            }
            $(el_window).css('width', event.data.width);
        }

        if ( event.data.height !== undefined ) {
            event.data.height = parseFloat(event.data.height);
            // must be at least 200
            if ( event.data.height < 200 )
            {
                event.data.height = 200;
            }
            $(el_window).css('height', event.data.height);
        }

        // send confirmation to requester window
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
        }, '*');
    }
    //--------------------------------------------------------
    // setWindowPosition
    //--------------------------------------------------------
    else if ( event.data.msg === 'setWindowPosition' && (event.data.x !== undefined || event.data.y !== undefined) ) {
        const el_window = ipc_target_window(event.data.appInstanceID, event.data.window_id);

        // window not found
        if ( !el_window || el_window.length === 0 )
        {
            return;
        }

        // convert to number and set
        if ( event.data.x !== undefined ) {
            event.data.x = parseFloat(event.data.x);
            // we don't want the window to go off the left edge of the screen
            if ( event.data.x < 0 )
            {
                event.data.x = 0;
            }
            // we don't want the window to go off the right edge of the screen
            if ( event.data.x > window.innerWidth - 100 )
            {
                event.data.x = window.innerWidth - 100;
            }
            // set window left
            $(el_window).css('left', parseFloat(event.data.x));
        }

        if ( event.data.y !== undefined ) {
            event.data.y = parseFloat(event.data.y);
            // we don't want the window to go off the top edge of the screen
            if ( event.data.y < 0 )
            {
                event.data.y = 0;
            }
            // we don't want the window to go off the bottom edge of the screen
            if ( event.data.y > window.innerHeight - 100 )
            {
                event.data.y = window.innerHeight - 100;
            }
            // set window top
            $(el_window).css('top', parseFloat(event.data.y));
        }

        // send confirmation to requester window
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
        }, '*');
    }
    //--------------------------------------------------------
    // setWindowX
    //--------------------------------------------------------
    else if ( event.data.msg === 'setWindowX' && (event.data.x !== undefined) ) {
        const el_window = ipc_target_window(event.data.appInstanceID, event.data.window_id);

        // window not found
        if ( !el_window || el_window.length === 0 )
        {
            return;
        }

        // convert to number and set
        if ( event.data.x !== undefined ) {
            event.data.x = parseFloat(event.data.x);
            // we don't want the window to go off the left edge of the screen
            if ( event.data.x < 0 )
            {
                event.data.x = 0;
            }
            // we don't want the window to go off the right edge of the screen
            if ( event.data.x > window.innerWidth - 100 )
            {
                event.data.x = window.innerWidth - 100;
            }
            // set window left
            $(el_window).css('left', parseFloat(event.data.x));
        }

        // send confirmation to requester window
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
        }, '*');
    }
    //--------------------------------------------------------
    // setWindowY
    //--------------------------------------------------------
    else if ( event.data.msg === 'setWindowY' && (event.data.y !== undefined) ) {
        const el_window = ipc_target_window(event.data.appInstanceID, event.data.window_id);

        // window not found
        if ( !el_window || el_window.length === 0 )
        {
            return;
        }

        // convert to number and set
        if ( event.data.y !== undefined ) {
            event.data.y = parseFloat(event.data.y);
            // we don't want the window to go off the top edge of the screen
            if ( event.data.y < 0 )
            {
                event.data.y = 0;
            }
            // we don't want the window to go off the bottom edge of the screen
            if ( event.data.y > window.innerHeight - 100 )
            {
                event.data.y = window.innerHeight - 100;
            }
            // set window top
            $(el_window).css('top', parseFloat(event.data.y));
        }

        // send confirmation to requester window
        target_iframe.contentWindow.postMessage({
            original_msg_id: msg_id,
        }, '*');
    }
    //--------------------------------------------------------
    // watchItem
    //--------------------------------------------------------
    else if ( event.data.msg === 'watchItem' && event.data.item_uid !== undefined ) {
        // Taken only for a file this app can see; see `helpers/watchItems.js`.
        addItemWatcher(event.data.item_uid, event.data.appInstanceID, app_uuid);
    }
    //--------------------------------------------------------
    // readAppDataFile
    //--------------------------------------------------------
    else if ( event.data.msg === 'readAppDataFile' && event.data.path !== undefined ) {
        // resolve path to absolute
        event.data.path = path.resolve(event.data.path);

        // join with appdata dir
        const file_path = path.join(window.appdata_path, app_uuid, event.data.path);

        puter.fs.sign(app_uuid, {
            path: file_path,
            action: 'write',
        }, function (signature) {
            signature = signature.items;
            signature.signatures = signature.signatures ?? [signature];
            if ( signature.signatures.length > 0 && signature.signatures[0].path ) {
                signature.signatures[0].path = privacy_aware_path(signature.signatures[0].path);
                // send confirmation to requester window
                target_iframe.contentWindow.postMessage({
                    msg: 'readAppDataFileSucceeded',
                    original_msg_id: msg_id,
                    item: signature.signatures[0],
                }, '*');
            } else {
                // send error to requester window
                target_iframe.contentWindow.postMessage({
                    msg: 'readAppDataFileFailed',
                    original_msg_id: msg_id,
                }, '*');
            }
        });
    }
    //--------------------------------------------------------
    // getAppData
    //--------------------------------------------------------
    // todo appdata should be provided from the /open_item api call
    else if ( event.data.msg === 'getAppData' ) {
        if ( window.appdata_signatures[app_uuid] ) {
            target_iframe.contentWindow.postMessage({
                msg: 'getAppDataSucceeded',
                original_msg_id: msg_id,
                item: window.appdata_signatures[app_uuid],
            }, '*');
        }
        // make app directory if it doesn't exist
        puter.fs.mkdir({
            path: path.join(window.appdata_path, app_uuid),
            rename: false,
            overwrite: false,
            success: function (dir) {
                puter.fs.sign(app_uuid, {
                    uid: dir.uid,
                    action: 'write',
                    success: function (signature) {
                        signature = signature.items;
                        window.appdata_signatures[app_uuid] = signature;
                        // send confirmation to requester window
                        target_iframe.contentWindow.postMessage({
                            msg: 'getAppDataSucceeded',
                            original_msg_id: msg_id,
                            item: signature,
                        }, '*');
                    },
                });
            },
            error: function (err) {
                if ( err.existing_fsentry || err.code === 'path_exists' ) {
                    puter.fs.sign(app_uuid, {
                        uid: err.existing_fsentry.uid,
                        action: 'write',
                        success: function (signature) {
                            signature = signature.items;
                            window.appdata_signatures[app_uuid] = signature;
                            // send confirmation to requester window
                            target_iframe.contentWindow.postMessage({
                                msg: 'getAppDataSucceeded',
                                original_msg_id: msg_id,
                                item: signature,
                            }, '*');
                        },
                    });
                }
            },
        });
    }
    //--------------------------------------------------------
    // requestPermission
    //--------------------------------------------------------
    else if ( event.data.msg === 'requestPermission' ) {
        // Always respond, even on validation/auth failure, so the SDK's
        // promise settles instead of hanging forever.
        // The app can close its own window while the dialog is up, which
        // tears down the iframe — posting into it must not throw.
        // `permissions` names what was written when the user picked a team.
        // Posted to the requester's origin, so a frame that navigated away
        // meanwhile isn't told; an opaque origin can't be targeted.
        const reply_origin = event.origin && event.origin !== 'null' ? event.origin : '*';
        const respond = (granted, permissions) => {
            try {
                target_iframe?.contentWindow?.postMessage({
                    msg: 'permissionGranted',
                    granted: granted,
                    ...(granted && permissions ? { permissions } : {}),
                    original_msg_id: msg_id,
                }, reply_origin);
            } catch ( e ) {
                console.error('requestPermission: could not answer the app', e);
            }
        };

        // auth
        try {
            if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) )
            {
                respond(false);
                return;
            }
        } catch ( e ) {
            // `ipc_listener` has no outer catch, so a throw from the signup
            // window escapes before any reply is sent and leaves the app waiting
            // forever — the exact hang `respond` was added to rule out.
            console.error('IPC requestPermission: auth gate failed', e);
            respond(false);
            return;
        }

        // options must be an object. `typeof null === 'object'`, so null has to
        // be caught here too — reading `.permission` off it throws, and the
        // throw escapes before any reply, hanging the caller's promise forever.
        if ( ! event.data.options || typeof event.data.options !== 'object' )
        {
            event.data.options = {};
        }

        // One of `permission` (a string) or `permissions` (a non-empty list of
        // strings) must be provided. The dialog validates the strings
        // themselves; this only rejects a shape it cannot read.
        const requested_permissions = Array.isArray(event.data.options.permissions)
            ? event.data.options.permissions
            : [event.data.options.permission];
        // Capped to match the server: otherwise the dialog renders every row and
        // the grant 400s after Allow — consent for something ungrantable.
        const MAX_REQUESTED_PERMISSIONS = 16;
        if ( requested_permissions.length === 0
            || requested_permissions.length > MAX_REQUESTED_PERMISSIONS
            || requested_permissions.some(p => !p || typeof p !== 'string') )
        {
            console.error('IPC requestPermission requires parameter { permission } or { permissions }', event.data);
            respond(false);
            return;
        }

        // Accepted values mirror the grant endpoint's; anything else is a
        // malformed request, same as a bad permission list.
        const requested_create = event.data.options.create;
        if ( requested_create !== undefined
            && requested_create !== true
            && requested_create !== false
            && requested_create !== 'dir'
            && requested_create !== 'file' )
        {
            console.error('IPC requestPermission requires `create` to be true, false, "dir", or "file"', event.data);
            respond(false);
            return;
        }

        // The SDK leaves push to the desktop, which tells a website's own grant apart.
        // A push grant held for Puter isn't asked again beside what's missing.
        const asked_permissions = await withoutHeldPush(requested_permissions, app_uuid);
        if ( asked_permissions.length < requested_permissions.length
            && ( asked_permissions.length === 0
                || await appHoldsPermissions(asked_permissions, app_uuid) ) )
        {
            respond(true);
            return;
        }

        let granted_permissions;
        let granted = await UIPermissionDialog({
            // Both forms: the dialog reads `permissions`, and `permission` keeps
            // the single-scope path working for callers (and dialog versions)
            // that only know the scalar. A multi-scope request with no list
            // support is refused rather than partially granted.
            permissions: asked_permissions,
            permission: asked_permissions.length === 1
                ? asked_permissions[0]
                : undefined,
            app_uid: app_uuid,
            app_name: app_name,
            create: requested_create,
            on_grant: (permissions) => {
                granted_permissions = permissions;
            },
        });

        // report the user's decision to the requester window
        respond(granted === true, granted_permissions);
        $(target_iframe).get(0)?.focus({ preventScroll: true });
    }
    //--------------------------------------------------------
    // showFeedbackDialog
    //--------------------------------------------------------
    else if ( event.data.msg === 'showFeedbackDialog' ) {
        // Always respond, even on failure, so the SDK's promise settles
        // instead of hanging forever. The app can close its own window while
        // the dialog is up, which tears down the iframe — posting into it
        // must not throw.
        const respond = (sent) => {
            target_iframe?.contentWindow?.postMessage({
                msg: 'feedbackDialogClosed',
                sent: sent === true,
                original_msg_id: msg_id,
            }, '*');
        };

        // One dialog at a time (see the state at the top of this file).
        // Checked before the auth gate too: for a signed-out user the gate
        // opens a full-page signup window, and a second call must not stack
        // another one on top of it.
        if ( ! feedback_dialog_guard.mayOpen() ) {
            // The app gets the same `false` a dismissal produces, so say why
            // here: from the app's side a refused call is indistinguishable
            // from a user who closed the dialog.
            console.warn('IPC showFeedbackDialog: a feedback dialog is already open; ignoring this call');
            respond(false);
            return;
        }

        feedback_dialog_guard.markOpened();
        let sent = false;
        try {
            // auth
            try {
                if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) )
                {
                    respond(false);
                    return;
                }
            } catch ( e ) {
                // `ipc_listener` has no outer catch, so a throw from the signup
                // window would escape before any reply and hang the app.
                console.error('IPC showFeedbackDialog: auth gate failed', e);
                respond(false);
                return;
            }

            try {
                // The target app is this message's sender — identified by the
                // GUI's own registry (`data-app_uuid` on the window that owns the
                // validated source iframe), never by anything in the message, so
                // an app can only ever open the feedback dialog for itself.
                sent = await UIWindowAppFeedback({
                    app: app_uuid || app_name,
                    source: 'app',
                });
            } catch ( e ) {
                console.error('IPC showFeedbackDialog failed', e);
            }

            respond(sent === true);
            $(target_iframe).get(0)?.focus({ preventScroll: true });
        } finally {
            feedback_dialog_guard.markClosed();
        }
    }
    // -- enablePush --
    else if ( event.data.msg === 'enablePush' ) {
        // Always respond, into an iframe that may be gone by then.
        const respond = (state) => {
            target_iframe?.contentWindow?.postMessage({
                msg: 'pushEnabled',
                state,
                original_msg_id: msg_id,
            }, '*');
        };

        // One dialog at a time, checked before the auth gate as for the feedback dialog.
        if ( ! enable_push_dialog_guard.mayOpen() ) {
            console.warn('IPC enablePush: a dialog is already open; ignoring this call');
            respond('unavailable');
            return;
        }

        enable_push_dialog_guard.markOpened();
        try {
            try {
                if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) )
                {
                    respond('unavailable');
                    return;
                }
            } catch ( e ) {
                console.error('IPC enablePush: auth gate failed', e);
                respond('unavailable');
                return;
            }

            let state = 'unavailable';
            try {
                // The push dialog says this app wants to send pushes, so an app that may not asks for that first.
                state = await appHoldsForPuter([PUSH_PERMISSION], app_uuid)
                    ? await UIEnablePushDialog({ app_name })
                    : await askPushPermission({ app_uid: app_uuid, app_name });
            } catch ( e ) {
                console.error('IPC enablePush failed', e);
            }
            respond(state);
            $(target_iframe).get(0)?.focus({ preventScroll: true });
        } finally {
            enable_push_dialog_guard.markClosed();
        }
    }
    //--------------------------------------------------------
    // attachCustomDomain / detachCustomDomain
    //--------------------------------------------------------
    else if ( event.data.msg === 'attachCustomDomain' || event.data.msg === 'detachCustomDomain' ) {
        const detaching = event.data.msg === 'detachCustomDomain';
        // Always answer, as for showFeedbackDialog: the SDK promise only
        // settles on a reply.
        const respond = (answer) => {
            target_iframe?.contentWindow?.postMessage(detaching
                ? { msg: 'customDomainDetached', domains: answer ?? [], original_msg_id: msg_id }
                : { msg: 'customDomainAttached', domain: answer ?? null, original_msg_id: msg_id }, '*');
        };

        const subdomain = typeof event.data.subdomain === 'string' ? event.data.subdomain : '';
        if ( ! subdomain || ! custom_domain_dialog_guard.mayOpen() ) {
            respond(null);
            return;
        }

        custom_domain_dialog_guard.markOpened();
        try {
            try {
                if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) ) {
                    respond(null);
                    return;
                }
            } catch ( e ) {
                console.error(`IPC ${event.data.msg}: auth gate failed`, e);
                respond(null);
                return;
            }

            let answer = null;
            try {
                // The requester shown is the app's registered name from the
                // GUI's own records; its window title is app-controlled.
                answer = await UIWindowAttachCustomDomain({
                    subdomain,
                    requester: app_name,
                    mode: detaching ? 'detach' : 'attach',
                });
            } catch ( e ) {
                console.error(`IPC ${event.data.msg} failed`, e);
            }
            respond(answer);
            $(target_iframe).get(0)?.focus({ preventScroll: true });
        } finally {
            custom_domain_dialog_guard.markClosed();
        }
    }
    //--------------------------------------------------------
    // showFontPicker
    //--------------------------------------------------------
    else if ( event.data.msg === 'showFontPicker' ) {
        // auth
        if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) )
        {
            target_iframe.contentWindow?.postMessage({
                msg: 'fontPicked',
                font: false,
                original_msg_id: msg_id,
            }, '*');
            return;
        }

        // set options
        if ( typeof event.data.options === 'string' ) {
            event.data.options = { defaultFont: event.data.options };
        }
        event.data.options = event.data.options ?? {};

        // clear window_options for security reasons
        event.data.options.window_options = {};

        // Set app as parent window of font picker window
        event.data.options.window_options.parent_uuid = event.data.appInstanceID;

        // Open font picker
        let selected_font = await UIWindowFontPicker(event.data.options);

        // send selected font to requester window
        target_iframe.contentWindow.postMessage({
            msg: 'fontPicked',
            original_msg_id: msg_id,
            font: selected_font,
        }, '*');
        $(target_iframe).get(0).focus({ preventScroll: true });
    }
    //--------------------------------------------------------
    // showColorPicker
    //--------------------------------------------------------
    else if ( event.data.msg === 'showColorPicker' ) {
        // Auth
        if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) )
        {
            target_iframe.contentWindow?.postMessage({
                msg: 'colorPicked',
                color: null,
                original_msg_id: msg_id,
            }, '*');
            return;
        }

        const options = typeof event.data.options === 'string'
            ? { defaultColor: event.data.options }
            : (event.data.options ?? {});
        const requested_color = options.defaultValue ?? options.defaultColor ?? options.default;
        // The picker has no alpha, so an 8-digit hex loses its last two digits.
        // Anything still not a 3- or 6-digit hex is left out: older builds of
        // the picker fail to open on it.
        const default_color = typeof requested_color === 'string'
            ? requested_color.trim().replace(/^(#?[0-9a-f]{6})[0-9a-f]{2}$/i, '$1')
            : '';

        // The same picker puter.js shows outside Puter, so an app gets one
        // answer shape everywhere: a 6-digit hex string, or null on cancel.
        const picker = document.createElement('puter-color-picker');
        if ( /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.test(default_color) ) picker.setAttribute('default-color', default_color);
        const selected_color = await new Promise((resolve) => {
            picker.addEventListener('response', (e) => resolve(e.detail ?? null), { once: true });
            document.body.appendChild(picker);
            picker.open();
        });
        // Older builds leave the element behind when Escape closes it.
        picker.remove();

        // The app may have closed while the picker was up.
        target_iframe.contentWindow?.postMessage({
            msg: 'colorPicked',
            original_msg_id: msg_id,
            color: selected_color,
        }, '*');
        $(target_iframe).get(0).focus({ preventScroll: true });
    }
    //--------------------------------------------------------
    // showSaveFilePicker
    //--------------------------------------------------------
    else if ( event.data.msg === 'showSaveFilePicker' ) {
        // Only copy and move have a matching consent prompt; refuse anything else.
        if ( event.data.source_path && !['copy', 'move'].includes(event.data.save_type) ) {
            target_iframe.contentWindow.postMessage({
                msg: 'fileSaveCancelled',
                original_msg_id: msg_id,
            }, '*');
            return;
        }

        //auth
        if ( !window.is_auth() && !(await UIAuthSignup({ referrer: app_name })) )
        {
            target_iframe.contentWindow?.postMessage({
                msg: 'fileSaveCancelled',
                original_msg_id: msg_id,
            }, '*');
            return;
        }

        //disable parent window
        $el_parent_window.addClass('window-disabled');
        $el_parent_disable_mask.show();
        $el_parent_disable_mask.css('z-index', parseInt($el_parent_window.css('z-index')) + 1);
        $(target_iframe).blur();

        const answer = createSavePickerAnswer({
            // Gone if the app's own window closed first.
            cancelled: () => target_iframe.contentWindow?.postMessage({
                msg: 'fileSaveCancelled',
                original_msg_id: msg_id,
            }, '*'),
        });

        const tell_caller_and_update_views = async ({
            target_path,
            el_filedialog_window,
            res,
        }) => {
            let file_signature;
            try {
                file_signature = (await signSavedFile(app_uuid, res.uid)).items;
            } catch ( err ) {
                console.error(err);
                await UIAlert({
                    message: i18n('save_file_not_returned', [], false),
                    parent_uuid: $(el_filedialog_window).attr('data-element_uuid'),
                });
                answer.cancel();
            }

            if ( file_signature && answer.saved() ) {
                target_iframe.contentWindow?.postMessage({
                    msg: 'fileSaved',
                    original_msg_id: msg_id,
                    filename: res.name,
                    saved_file: {
                        name: file_signature.fsentry_name,
                        readURL: file_signature.read_url,
                        writeURL: file_signature.write_url,
                        metadataURL: file_signature.metadata_url,
                        type: file_signature.type,
                        uid: file_signature.uid,
                        path: privacy_aware_path(res.path),
                    },
                }, replyOrigin(event.origin));
            }

            $(target_iframe).get(0).focus({ preventScroll: true });
            // Update matching items on open windows
            // todo don't blanket-update, mostly files with thumbnails really need to be updated
            // first remove overwritten items
            $(`.item[data-uid="${res.uid}"]`).removeItems();
            // now add new items
            UIItem({
                appendTo: atPath('.item-container', path.dirname(target_path)),
                immutable: res.immutable || res.writable === false,
                associated_app_name: res.associated_app?.name,
                path: target_path,
                icon: await item_icon(res),
                name: path.basename(target_path),
                uid: res.uid,
                size: res.size,
                modified: res.modified,
                type: res.type,
                is_dir: false,
                suggested_apps: res.suggested_apps,
            });
            // sort each window
            atPath('.item-container', path.dirname(target_path)).each(function () {
                window.sort_items(this, $(this).attr('data-sort_by'), $(this).attr('data-sort_order'));
            });
            $(el_filedialog_window).close();
            window.show_save_account_notice_if_needed();
        };

        const write_file_tell_caller_and_update_views = async ({
            target_path, el_filedialog_window,
            file_to_upload, overwrite,
        }) => {
            const res = await answer.write(() => puter.fs.write(
                target_path,
                file_to_upload,
                {
                    dedupeName: false,
                    overwrite: overwrite,
                },
            ));
            if ( ! res ) return;

            await tell_caller_and_update_views({ res, el_filedialog_window, target_path });
        };

        const handle_url_save = async ({ target_path, el_filedialog_window }) => {
            let file_to_upload;
            try {
                file_to_upload = await fetchUrlAsFile(event.data.url, path.basename(target_path), {
                    signal: answer.signal,
                });
            } catch ( err ) {
                // Closing the dialog stops the download and has answered already.
                if ( answer.answered ) return;
                await UIAlert({
                    message: i18n(err.code ?? 'url_save_failed', [], false),
                    parent_uuid: $(el_filedialog_window).attr('data-element_uuid'),
                });
                return;
            }
            return await handle_data_save({ target_path, el_filedialog_window, file_to_upload });
        };

        const handle_data_save = async ({ target_path, el_filedialog_window, file_to_upload }) => {
            const written = await window.handle_same_name_exists({
                action: async ({ overwrite }) => {
                    await write_file_tell_caller_and_update_views({
                        target_path,
                        el_filedialog_window,
                        file_to_upload,
                        overwrite,
                    });
                },
                parent_uuid: $(el_filedialog_window).attr('data-element_uuid'),
            });

            if ( written ) return true;
            $(el_filedialog_window).find('.window-disable-mask, .busy-indicator').hide();
        };

        const handle_move_save = async ({
            // when 'source_path' has a value, 'save_type' is checked to determine
            // if a fs.move() or fs.copy() needs to be performed.
            save_type,

            source_path, target_path, el_filedialog_window,
        }) => {
            // source path must be in appdata directory
            const stat_info = await puter.fs.stat({ path: source_path, consistency: 'eventual' });
            if ( !stat_info.appdata_app || stat_info.appdata_app !== app_uuid ) {
                const source_file_owner = stat_info?.appdata_app ?? 'the user';
                if ( stat_info.appdata_app && stat_info.appdata_app !== app_uuid ) {
                    await UIAlert({
                        message: 'apps are prohibited from accessing AppData of other apps',
                    });
                    return;
                }
                if ( save_type === 'move' ) {
                    await UIAlert({
                        message: `the app <b>${app_name}</b> tried to illegally move a file owned by ${source_file_owner}`,
                    });
                    return;
                }
                const FORCE_ALLOWED_APPS = [
                    'app-dc2505ed-9844-4298-92fa-b72873b8381e', // OnlyOffice Word Processor
                    'app-064a54ac-d07d-481e-b38c-ceb99345013d', // OnlyOffice Spreadsheet application
                    'app-60b1382b-3367-4968-9259-23930c6fd376', // OnlyOffice Presentation Editor
                    'app-075ddc0b-2d4e-460e-9664-a8d21b960c4a', // OnlyOffice PDF editor
                ];

                let alert_resp;
                if ( FORCE_ALLOWED_APPS.includes(app_uuid) ) {
                    alert_resp = true;
                } else {
                    alert_resp = await UIAlert({
                        message: `the app ${app_name} is trying to copy ${source_path}; is this okay?`,
                        buttons: [
                            {
                                label: i18n('yes'),
                                value: true,
                                type: 'primary',
                            },
                            {
                                label: i18n('no'),
                                value: false,
                                type: 'secondary',
                            },
                        ],
                    });
                }

                // `alert_resp` will be `"false"`, but this check is forward-compatible
                // with a version of UIAlert that returns `false`.
                if ( !alert_resp || alert_resp === 'false' ) return;
            }

            let node;
            const written = await window.handle_same_name_exists({
                action: async ({ overwrite }) => {
                    node = await answer.write(async () => {
                        if ( overwrite ) {
                            await puter.fs.delete(target_path);
                        }

                        if ( save_type === 'move' ) {
                            await puter.fs.move(source_path, target_path);
                        } else {
                            const target_dir = path.dirname(target_path);
                            const new_name = path.basename(target_path);
                            await puter.fs.copy(source_path, target_dir, {
                                newName: new_name,
                            });
                        }
                        return await puter.fs.stat(target_path);
                    });
                },
                parent_uuid: $(el_filedialog_window).attr('data-element_uuid'),
            });

            if ( node ) {
                await tell_caller_and_update_views({ res: node, el_filedialog_window, target_path });
                if ( written ) return true;
            } else {
                answer.cancel();
                return true;
            }

            $(el_filedialog_window).find('.window-disable-mask, .busy-indicator').hide();
        };

        await UIWindow({
            path: `/${ window.user.username }/Desktop`,
            // this is the uuid of the window to which this dialog will return
            parent_uuid: event.data.appInstanceID,
            show_maximize_button: false,
            show_minimize_button: false,
            title: i18n('Save As…'),
            is_dir: true,
            is_saveFileDialog: true,
            saveFileDialog_default_filename: event.data.suggestedName ?? '',
            selectable_body: false,
            iframe_msg_uid: msg_id,
            center: true,
            initiating_app_uuid: app_uuid,
            onDialogCancel: () => answer.cancel(),
            on_close: () => answer.close(),
            onSaveFileDialogSave: async function (target_path, el_filedialog_window) {
                if ( ! answer.startSave() ) return;
                $(el_filedialog_window).find('.window-disable-mask, .busy-indicator').show();
                let busy_init_ts = Date.now();

                try {
                    if ( event.data.url ) {
                        await handle_url_save({ target_path, el_filedialog_window });
                    } else if ( event.data.source_path ) {
                        await handle_move_save({
                            save_type: event.data.save_type,
                            source_path: event.data.source_path,
                            target_path,
                            el_filedialog_window,
                        });
                    } else {
                        await handle_data_save({
                            target_path,
                            el_filedialog_window,
                            file_to_upload: new File([event.data.content], path.basename(target_path)),
                        });
                    }
                } catch ( err ) {
                    console.error(err);
                    if ( ! answer.answered ) {
                        await UIAlert({
                            message: err?.message ?? i18n('error_unknown_cause'),
                            parent_uuid: $(el_filedialog_window).attr('data-element_uuid'),
                        });
                    }
                } finally {
                    answer.endSave();
                }
                // A save that ends without fileSaved closes the dialog as cancelled.
                answer.cancel();

                let busy_duration = (Date.now() - busy_init_ts);
                if ( busy_duration >= window.busy_indicator_hide_delay ) {
                    $(el_filedialog_window).close();
                } else {
                    setTimeout(() => {
                        // close this dialog
                        $(el_filedialog_window).close();
                    }, Math.abs(window.busy_indicator_hide_delay - busy_duration));
                }
            },
        });
    }
    //--------------------------------------------------------
    // saveToPictures/Desktop/Documents/Videos/Audio/AppData (removed)
    //--------------------------------------------------------
    // These legacy handlers wrote into standard user folders with no
    // permission prompt — an app only had to post the message. They were
    // never exposed through puter.js or documented, so the only callers are
    // hand-rolled postMessage. Removed rather than gated: the write needs
    // the same consent as any other filesystem write, and `puter.fs.write`
    // already provides that path.
    //
    // Answered explicitly instead of falling through, so a legacy caller
    // fails fast rather than awaiting a reply that never arrives.
    else if (( event.data.msg === 'saveToPictures' || event.data.msg === 'saveToDesktop' || event.data.msg === 'saveToAppData' ||
        event.data.msg === 'saveToDocuments' || event.data.msg === 'saveToVideos' || event.data.msg === 'saveToAudio' )) {
        console.warn(`The method ${event.data.msg} has been removed - use puter.fs.write() instead.`);
        target_iframe.contentWindow.postMessage({
            msg: 'error',
            original_msg_id: msg_id,
            error: {
                code: 'method_removed',
                message: `${event.data.msg} has been removed. Use puter.fs.write() instead.`,
            },
        }, '*');
    }
    //--------------------------------------------------------
    // messageToApp
    //--------------------------------------------------------
    else if ( event.data.msg === 'messageToApp' ) {
        const { appInstanceID, targetAppInstanceID, targetAppOrigin, contents, transfer } = event.data;
        // TODO: Determine if we should allow the message
        // TODO: Track message traffic between apps
        const svc_ipc = globalThis.services.get('ipc');
        // const svc_exec = globalThis.services()

        // pass on the message
        const conn = svc_ipc.get_connection(targetAppInstanceID);
        const target_iframe = conn ? null : window.iframe_for_app_instance(targetAppInstanceID);
        if ( ! conn && ! target_iframe ) {
            console.error('Failed to send message to non-existent app', event);
            return;
        }

        // The sender transferred these to us, so they have to keep moving: the
        // target app wants the objects themselves, not copies stranded here.
        // `transfer` is whatever the sending app put in the message and
        // postMessage is the authority on what may be transferred, so a bad
        // list throws (detaching nothing) — and `ipc_listener` has no outer
        // catch to stop that escaping.
        try {
            if ( conn ) {
                conn.send(contents, { transfer });
            } else {
                target_iframe.contentWindow.postMessage({
                    msg: 'messageToApp',
                    appInstanceID,
                    targetAppInstanceID,
                    contents,
                    transfer,
                }, targetAppOrigin, transfer);
            }
        } catch ( e ) {
            console.error('Failed to relay message between apps', e);
        }
    }
    //--------------------------------------------------------
    // closeApp
    //--------------------------------------------------------
    else if ( event.data.msg === 'closeApp' ) {
        const { appInstanceID, targetAppInstanceID } = event.data;

        const target_window = window.window_for_app_instance(targetAppInstanceID);
        if ( ! target_window ) {
            console.warn(`Failed to close non-existent app ${targetAppInstanceID}`);
            return;
        }

        // Check permissions
        const allowed = await (async () => {
            // Parents can close their children
            if ( target_window.dataset['parent_instance_id'] === appInstanceID ) {
                console.log(`⚠️ Allowing app ${appInstanceID} to close child app ${targetAppInstanceID}`);
                return true;
            }

            // God-mode apps can close anything. `godmode` arrives as a
            // boolean from /apps but was historically 0/1 — accept both.
            const app_info = await window.get_apps(app_name);
            if ( app_info.godmode === true || app_info.godmode === 1 ) {
                console.log(`⚠️ Allowing GODMODE app ${appInstanceID} to close app ${targetAppInstanceID}`);
                return true;
            }

            // TODO: What other situations should we allow?
            return false;
        })();

        if ( allowed ) {
            $(target_window).close();
        } else {
            console.warn(`⚠️ App ${appInstanceID} is not permitted to close app ${targetAppInstanceID}`);
        }
    }

    //--------------------------------------------------------
    // exit
    //--------------------------------------------------------
    else if ( event.data.msg === 'exit' ) {
        // Ensure status code is a number. Convert any truthy non-numbers to 1.
        let status_code = event.data.statusCode ?? 0;
        if ( status_code && (typeof status_code !== 'number') ) {
            status_code = 1;
        }

        $(window.window_for_app_instance(event.data.appInstanceID)).close({
            bypass_iframe_messaging: true,
            status_code,
        });
    }
};

if ( ! window.when_puter_happens ) window.when_puter_happens = [];
window.when_puter_happens.push(async () => {
    // puter.services was removed during the recent puter.js refactor. If the
    // service layer exists (older builds), use it; otherwise, attach the IPC
    // listener directly so apps can still communicate with the GUI.
    const svc_mgr = puter.services;
    const svc_xdIncoming = svc_mgr?.get?.('xd-incoming');
    if ( svc_mgr?.wait_for_init && svc_xdIncoming?.register_filter_listener ) {
        await svc_mgr.wait_for_init(['xd-incoming']);
        svc_xdIncoming.register_filter_listener(ipc_listener);
        return;
    }

    // Fallback: register message handler directly
    window.addEventListener('message', (event) => {
        const handled = new TeePromise();
        ipc_listener(event, handled);
    });
});
