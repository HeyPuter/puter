import EventListener from '../lib/EventListener.js';
import { PuterJSError } from '../lib/PuterJSError.js';
import FSItem from './FSItem.js';
import PuterDialog from './PuterDialog.js';
import { ancestorsAllowGuiEmbed, canFrameGuiEmbed, showFeedbackEmbed, showPopupFrame } from '../lib/guiEmbed.js';
import { hasUserActivation } from '../lib/auth-popup.js';
import { appIDOf } from '../lib/upgradePrompt.js';
import { topUpUrl, upgradeUrl } from './UsageLimitDialog.js';
import { checkPermissions } from './perms/lib/holds.js';
import { PUSH_NOTIFICATIONS_PERMISSION, TEAM_MEMBERS_PICK_PERMISSION } from './perms/lib/permissionStrings.js';


/**
 * How each custom domain dialog is reached: the desktop feature that marks
 * its handler, the desktop message, and the GUI popup action and its reply.
 *
 * @typedef {{ method: string, feature: string, unsupported: string, ipcMsg: string, action: 'attach-custom-domain' | 'detach-custom-domain', replyMsg: string, title: string }} CustomDomainDialog
 */
/** @type {{ attach: CustomDomainDialog, detach: CustomDomainDialog }} */
const CUSTOM_DOMAIN_DIALOGS = {
    attach: {
        method: 'attach',
        feature: 'custom-domains',
        unsupported: 'Custom domains are not available on this Puter desktop',
        ipcMsg: 'attachCustomDomain',
        action: 'attach-custom-domain',
        replyMsg: 'customDomainAttached',
        title: 'Connect a custom domain',
    },
    detach: {
        method: 'detach',
        feature: 'custom-domains-detach',
        unsupported: 'Removing custom domains is not available on this Puter desktop',
        ipcMsg: 'detachCustomDomain',
        action: 'detach-custom-domain',
        replyMsg: 'customDomainDetached',
        title: 'Remove a custom domain',
    },
};

/**
 * A button shown in an `alert()` dialog.
 *
 * @typedef {Object} AlertButton
 * @property {string} label Text displayed on the button.
 * @property {string} [value] Value returned when this button is pressed. Defaults to `label` if not set.
 * @property {'primary' | 'success' | 'info' | 'warning' | 'danger'} [type] Visual style of the button.
 */

/**
 * Options that configure an `alert()` dialog.
 *
 * @typedef {Object} AlertOptions
 * @property {'primary' | 'success' | 'info' | 'warning' | 'danger'} [type] Visual style of the alert
 * dialog.
 * @property {string} [body_icon] Icon URL shown in the dialog body. Takes precedence over `icon`.
 * @property {string} [icon] Icon URL shown in the dialog body, used when `body_icon` is not set.
 */

/**
 * Options that configure a `prompt()` dialog.
 *
 * @typedef {Object} PromptOptions
 * @property {string} [defaultValue] Value the input is pre-filled with.
 */

/**
 * A single item in a context menu. The string `'-'` may be used in place of an
 * item to render a separator.
 *
 * @typedef {Object} ContextMenuItem
 * @property {string} label Text displayed for the menu item.
 * @property {() => void} [action] Function executed when the item is clicked. Not required for items
 * with submenus.
 * @property {string} [icon] Icon shown next to the label. Must be a base64-encoded image data URI
 * starting with `data:image`; other strings are ignored.
 * @property {string} [icon_active] Icon shown when the item is hovered or active. Must be a
 * base64-encoded image data URI starting with `data:image`; other strings are ignored.
 * @property {boolean} [disabled] If `true`, the item is disabled and unclickable. Defaults to `false`.
 * @property {(ContextMenuItem | '-')[]} [items] Submenu items. Specifying this creates a submenu.
 */

/**
 * A handle to a window created by `createWindow()`.
 *
 * @typedef {Object} WindowHandle
 * @property {string} id Identifier of the window, usable as the `window_id` argument to the
 * `setWindow*` methods.
 */

/**
 * Identifies a window: either a window id string or a window handle returned by
 * `createWindow()`.
 *
 * @typedef {string | WindowHandle} WindowIdentifier
 */

/**
 * Options that configure a context menu.
 *
 * @typedef {Object} ContextMenuOptions
 * @property {(ContextMenuItem | '-')[]} items Menu items and separators. Use the string `'-'` to insert
 * a separator.
 * @property {'dark' | 'light'} [theme] Forces the rendered menu's color theme. Only applies when
 * running standalone (`puter.env === 'web'`); ignored inside the Puter desktop (`puter.env === 'app'`).
 * When unset, the menu follows the system color-scheme preference.
 * @property {number} [x] X position of the menu, in pixels. Defaults to the cursor position.
 * Standalone only, with the same caveat as `theme`.
 * @property {number} [y] Y position of the menu, in pixels. Defaults to the cursor position.
 * Standalone only, with the same caveat as `theme`.
 */

/**
 * Options that configure a window created by `createWindow()`.
 *
 * @typedef {Object} WindowOptions
 * @property {boolean} [center] If `true`, the window is placed at the center of the screen.
 * @property {string} [content] Content of the window.
 * @property {boolean} [disable_parent_window] If `true`, the parent window is blocked until this window
 * is closed.
 * @property {boolean} [has_head] If `true`, the window has a head containing the icon and close,
 * minimize, and maximize buttons.
 * @property {number} [height] Height of the window in pixels.
 * @property {boolean} [is_resizable] If `true`, the user can resize the window.
 * @property {boolean} [show_in_taskbar] Deprecated and ignored.
 * @property {string} [title] Title of the window.
 * @property {number} [width] Width of the window in pixels.
 */

/**
 * Options that configure `launchApp()`.
 *
 * @typedef {Object} LaunchAppOptions
 * @property {string} [name] Name of the app to launch. If not provided, a new instance of the current
 * app is launched.
 * @property {string} [app_name] Legacy spelling of `name`.
 * @property {Record<string, unknown>} [args] Arguments to pass to the app.
 * @property {string[]} [file_paths] Paths of existing files to open with the launched app.
 * @property {FSItem[]} [items] `FSItem` objects to open with the launched app.
 * @property {string} [pseudonym] A pseudonym to launch the app under.
 * @property {boolean} [background] If `true`, the app starts with its window hidden, for an app
 * launched to do work rather than to be looked at. It can show itself with `puter.ui.showWindow()`.
 * @property {(connection: AppConnection) => void} [callback]
 */

/**
 * Theme data of the `themeChanged` event, which is deprecated and never sent.
 *
 * @typedef {Object} ThemeData
 * @property {{
 *     primaryHue: number,
 *     primarySaturation: string,
 *     primaryLightness: string,
 *     primaryAlpha: number,
 *     primaryColor: string,
 * }} palette `primaryHue` is the hue of the theme color; `primarySaturation` and `primaryLightness` are
 * percentage strings including the `%` sign; `primaryAlpha` runs from `0` to `1`; `primaryColor` is a
 * CSS color value for text.
 */

/**
 * A single item in a menubar menu. The string `'-'` may be used in place of an
 * item to render a separator.
 *
 * @typedef {Object} MenuItem
 * @property {string} label Text displayed for the menu item.
 * @property {string} [id]
 * @property {() => void} [action] Function executed when the item is clicked.
 * @property {(MenuItem | '-')[]} [items] Submenu items.
 * @property {string} [icon] URL or data URI of an icon shown next to the label.
 * @property {string} [icon_active] URL or data URI of an icon shown when the item is hovered or active.
 * Falls back to `icon` if not provided.
 * @property {boolean} [checked] If `true`, renders a checkmark next to the item. Use for toggleable
 * options.
 * @property {boolean} [disabled] If `true`, the item is visible but cannot be clicked.
 */

/**
 * Options that configure the menubar set by `setMenubar()`.
 *
 * @typedef {Object} MenubarOptions
 * @property {(MenuItem | '-')[]} items Menu items and separators. Use the string `'-'` to insert a
 * separator.
 * @property {'dark' | 'light'} [theme] Forces the rendered menubar's color theme. Only applies when
 * running standalone (`puter.env === 'web'`); ignored inside the Puter desktop (`puter.env === 'app'`).
 * When unset, the menubar follows the system color-scheme preference.
 */

/**
 * Options that configure `showOpenFilePicker()`.
 *
 * @typedef {Object} FilePickerOptions
 * @property {boolean} [multiple] If `true`, the user can select multiple files. Defaults to `false`.
 * @property {string | string[]} [accept] MIME types or file extensions accepted by the picker. Defaults
 * to `*​/*`. For example `'image/*'`, or `['.jpg', '.png']`.
 * @property {string} [path] Initial directory to open the picker in. Defaults to the user's Desktop.
 * The special prefix `%appdata%` resolves to the app's private appdata directory.
 */

/**
 * Options that configure `showColorPicker()`.
 *
 * @typedef {Object} ColorPickerOptions
 * @property {string} [defaultColor] The color initially selected when the picker opens, as a hex string. Alpha in an 8-digit hex is ignored.
 */

/**
 * Options that configure `showFontPicker()`.
 *
 * @typedef {Object} FontPickerOptions
 * @property {string} [defaultFont] The font initially selected when the picker opens.
 */

/**
 * Options that configure `showDirectoryPicker()`.
 *
 * @typedef {Object} DirectoryPickerOptions
 * @property {boolean} [multiple] If `true`, the user can select multiple directories. Defaults to
 * `false`.
 */

/**
 * Options that configure a notification shown by `notify()`.
 *
 * @typedef {Object} NotificationOptions
 * @property {string} [title] Title shown in the notification.
 * @property {string} [text] Body text shown under the title.
 * @property {string} [icon] Icon URL or Puter icon name (for example `bell.svg`).
 * @property {'info' | 'success' | 'warning' | 'error' | 'default'} [type] Visual style used to pick a
 * default icon and accent color when no `icon` is provided.
 * @property {number} [duration] Time in milliseconds before the notification auto-dismisses. Defaults
 * to `5000`; set to `0` to keep it until dismissed.
 * @property {boolean} [round_icon] If `true`, renders the icon as a circle.
 * @property {boolean} [roundIcon] Alias for `round_icon`.
 * @property {string} [uid] Optional ID to associate with the notification.
 * @property {unknown} [value] Optional value stored on the notification element.
 */

/**
 * Data passed to the `close` handler on an `AppConnection`.
 *
 * @typedef {Object} AppConnectionCloseEvent
 * @property {string} appInstanceID Instance ID of the app that closed.
 * @property {number} [statusCode]
 */

/**
 * Data passed to the `connection` event handler when another app requests a
 * connection to your app.
 *
 * @typedef {Object} ConnectionEvent
 * @property {AppConnection} conn Connection to the app that initiated the request.
 * @property {(value?: unknown) => void} accept Call `accept(value)` to accept the connection; `value`
 * is sent back to the requester.
 * @property {(value?: unknown) => void} reject Call `reject(value)` to reject the connection; `value`
 * is sent back to the requester.
 */

/**
 * The outcome the desktop reports back from a `launchApp()` request.
 *
 * @typedef {Object} LaunchAppResult
 * @property {boolean} launched
 * @property {string | null} [requestedAppName]
 * @property {string | null} [openedAppName]
 * @property {string | null} [appInstanceID]
 * @property {string | null} [appUid]
 * @property {boolean} [redirectedToFallback]
 * @property {boolean} [deniedPrivateAccess]
 * @property {{
 *     hasAccess: boolean,
 *     fallbackAppName?: string,
 *     fallbackArgs?: Record<string, unknown>,
 *     reason?: string,
 * }} [privateAccess]
 */

/**
 * A promise from a picker that also exposes `undefinedOnCancel`, which
 * resolves to `undefined` instead of staying pending when the user cancels.
 *
 * @template T
 * @typedef {Promise<T> & { undefinedOnCancel?: Promise<T | undefined> }} CancelAwarePromise
 */

const createDeferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

const PICKER_CANCELLED = Symbol('PICKER_CANCELLED');
// The popup pickers in older GUI builds spell these with one `l`.
const PICKER_CANCEL_MSGS = new Set([
    'fileOpenCancelled',
    'fileOpenCanceled',
    'fileSaveCancelled',
    'fileSaveCanceled',
    'directoryOpenCancelled',
    'directoryOpenCanceled',
]);

// A consent prompt covers a handful of scopes at most, and the popup carries
// them in its URL.
/**
 * An error shaped like the DOM's, so `err.name` reads the way it would from
 * the native picture-in-picture APIs.
 */
const pipError = (name, message) => {
    if ( typeof DOMException === 'function' ) return new DOMException(message, name);
    const err = new Error(message);
    err.name = name;
    return err;
};

const getGUIOrigin = (origin) => {
    try {
        return new URL(origin).origin;
    } catch {
        return null;
    }
};

/** Whether `params` carry a launch item: its name, uid and read URL. */
const hasLaunchItemParams = (params) =>
    params.has('puter.item.name') &&
    params.has('puter.item.uid') &&
    params.has('puter.item.read_url');

const MAX_REQUESTED_PERMISSIONS = 16;

// Short on purpose: a request usually spends a user gesture while it waits.
const PERMISSION_CHECK_TIMEOUT_MS = 2000;

/**
 * An interface for interacting with another app. Returned by the UI methods
 * that launch or connect to one; it cannot be constructed directly.
 *
 * - `postMessage(message, transfer)` sends a message to the target app.
 * - `on('message', handler)` listens for messages from it.
 * - `on('close', handler)` fires when it closes.
 *
 * @extends {EventListener<{ message: unknown, close: AppConnectionCloseEvent }>}
 */
export class AppConnection extends EventListener {
    // targetOrigin for postMessage() calls to Puter
    #puterOrigin = '*';

    // Whether the target app is open
    #isOpen;

    // Whether the target app uses the Puter SDK, and so accepts messages
    // (Closing and close events will still function.)
    #usesSDK;

    /**
     * Extra information the target app supplied when the connection was
     * established. Declared here because `from()` sets it on the instance.
     *
     * @type {(Record<string, unknown> & { launchResult?: LaunchAppResult }) | undefined}
     */
    response;

    static from (values, puter, { messageTarget, appInstanceID }) {
        const connection = new AppConnection(puter, {
            target: values.appInstanceID,
            usesSDK: values.usesSDK,
            messageTarget,
            appInstanceID,
        });

        // When a connection is established the app is able to
        // provide some additional information about itself
        connection.response = values.response;

        return connection;
    }

    constructor (puter, { target, usesSDK, messageTarget, appInstanceID }) {
        super([
            'message', // The target sent us something with postMessage()
            'close', // The target app was closed
        ]);
        this.messageTarget = messageTarget;
        this.appInstanceID = appInstanceID;
        this.targetAppInstanceID = target;
        this.#isOpen = true;
        this.#usesSDK = usesSDK;

        this.log = puter.logger.fields({
            category: 'ipc',
        });
        this.log.fields({
            cons_source: appInstanceID,
            source: puter.appInstanceID,
            target,
        }).info(`AppConnection created to ${target}`, this);

        this.#puterOrigin = getGUIOrigin(puter.defaultGUIOrigin);

        const onMessage = event => {
            // Relayed by the host environment; a window that guessed an
            // appInstanceID must not be able to forge one directly.
            if ( event.source !== this.messageTarget ||
                ! this.#puterOrigin || event.origin !== this.#puterOrigin ) return;
            if ( ! event.data ) return;

            if ( event.data.msg === 'messageToApp' ) {
                if ( event.data.appInstanceID !== this.targetAppInstanceID ) {
                    // Message is from a different AppConnection; ignore it.
                    return;
                }
                // TODO: does this check really make sense?
                if ( event.data.targetAppInstanceID !== this.appInstanceID ) {
                    console.error(`AppConnection received message intended for wrong app! appInstanceID=${this.appInstanceID}, target=${event.data.targetAppInstanceID}`);
                    return;
                }
                this.emit('message', event.data.contents);
                return;
            }

            if ( event.data.msg === 'appClosed' ) {
                if ( event.data.appInstanceID !== this.targetAppInstanceID ) {
                    // Message is from a different AppConnection; ignore it.
                    return;
                }

                this.#isOpen = false;
                // Nothing arrives for a closed app; don't hold the window.
                window.removeEventListener('message', onMessage);
                this.emit('close', {
                    appInstanceID: this.targetAppInstanceID,
                    statusCode: event.data.statusCode,
                });
            }
        };
        (globalThis.document) && window.addEventListener('message', onMessage);
    }

    /**
     * Whether the target app uses the Puter SDK. If it doesn't, messaging is
     * unavailable.
     *
     * @returns {boolean}
     */
    get usesSDK () {
        return this.#usesSDK;
    }

    /**
     * @overload
     * @param {unknown} message
     * @returns {void}
     */
    /**
     * @overload
     * @param {unknown} message
     * @param {Transferable[]} transfer
     * @returns {void}
     */
    /**
     * @overload
     * @param {unknown} message
     * @param {{ transfer?: Transferable[] }} options
     * @returns {void}
     */
    /**
     * Sends a message to the target app. Does nothing — beyond a console
     * warning — if the target isn't using the SDK, or the connection has
     * already closed.
     *
     * Objects listed in `transfer` move to the target app instead of being
     * copied, and become unusable here. Each one must also appear somewhere
     * inside `message`, which is where the target app reads it from.
     *
     * @param {unknown} message
     * @param {Transferable[] | { transfer?: Transferable[] }} [transferOrOptions]
     * @returns {void}
     */
    postMessage (message, transferOrOptions) {
        const transfer = Array.isArray(transferOrOptions)
            ? transferOrOptions
            : (transferOrOptions?.transfer ?? []);

        if ( ! Array.isArray(transfer) ) {
            throw {
                message: 'transfer must be an array of transferable objects',
                code: 'invalid_transfer_list',
            };
        }

        if ( ! this.#isOpen ) {
            console.warn('Trying to post message on a closed AppConnection');
            return;
        }

        if ( ! this.#usesSDK ) {
            console.warn('Trying to post message to a non-SDK app');
            return;
        }

        this.messageTarget.postMessage({
            msg: 'messageToApp',
            appInstanceID: this.appInstanceID,
            targetAppInstanceID: this.targetAppInstanceID,
            // Note: there was a TODO comment here about specifying the origin,
            // but this should not happen here; the origin should be specified
            // on the other side where the expected origin for the app is known.
            targetAppOrigin: '*',
            contents: message,
            // In the body as well as the transfer list: Puter relays this
            // message onward, and needs to know what to keep transferring.
            transfer,
        }, this.#puterOrigin, transfer);
    }

    /**
     * Attempts to close the target app. An app may close apps it launched
     * itself; without that permission, or once already closed, this does
     * nothing beyond a console warning.
     *
     * @returns {void}
     */
    close () {
        if ( ! this.#isOpen ) {
            console.warn('Trying to close an app on a closed AppConnection');
            return;
        }

        this.messageTarget.postMessage({
            msg: 'closeApp',
            appInstanceID: this.appInstanceID,
            targetAppInstanceID: this.targetAppInstanceID,
        }, this.#puterOrigin);
    }
}

/**
 * The UI API: tools for creating rich user interfaces and interacting with the
 * Puter desktop environment, including dialogs, window management, file
 * pickers, and desktop integration.
 *
 * @extends {EventListener<{
 *     localeChanged: { language: string },
 *     themeChanged: ThemeData,
 *     connection: ConnectionEvent,
 *     notificationClick: unknown,
 * }>}
 */
export class UIModule extends EventListener {
    // Used to generate a unique message id for each message sent to the host environment
    // we start from 1 because 0 is falsy and we want to avoid that for the message id
    #messageID = 1;

    // Read once at load: an app's router may rewrite the URL afterwards, and
    // an app tab's launch params are cleared from its address bar.
    #launchParams = new URLSearchParams(globalThis.location?.search ?? '');

    #guiFeatures = this.#launchParams.get('puter.gui_features')?.split(',') ?? [];

    // Set while the framed feedback dialog is open on a first-party page.
    #feedbackEmbedOpen = false;

    // The framed upgrade showing, which a call made while it's open joins.
    #upgradeFrame = null;

    /** @type {Set<() => void>} */
    #upgradeListeners = new Set();

    // The top-up showing, framed or about to open in a tab, which a call made meanwhile joins.
    #topUpFrame = null;

    // The framed email confirmation showing, which a call made while it's open joins.
    #emailConfirmationFrame = null;

    // Whether the framed custom domain dialog is showing, or about to.
    #customDomainFrameOpen = false;

    // Holds the callback functions for the various events
    // that are triggered when a watched item has changed.
    itemWatchCallbackFunctions = [];

    // Holds the unique app instance ID that is provided by the host environment
    appInstanceID;

    // Holds the unique app instance ID for the parent (if any), which is provided by the host environment
    parentInstanceID;

    // If we have a parent app, holds an AppConnection to it
    #parentAppConnection = null;

    // Holds the callback functions for the various events
    // that can be triggered by the host environment's messages.
    #callbackFunctions = [];

    // onWindowClose() is executed right before the window is closed. Users can override this function
    // to perform a variety of tasks right before window is closed. Users can override this function.
    #onWindowClose;

    // When an item is opened by this app in any way onItemsOpened() is executed. Users can override this function.
    #onItemsOpened;

    #onLaunchedWithItems;

    // Runs when the window from requestPictureInPicture() goes away on its own.
    #onPictureInPictureClosed = null;

    // List of events that can be listened to.
    #eventNames;

    // The most recent value that we received for a given broadcast, by name.
    #lastBroadcastValue = new Map(); // name -> data

    #overlayActive = false;
    #overlayTimer = null;

    // The picker popups we opened in `web` env, so their replies can be told
    // apart from any other window that can reach us.
    #pickerPopups = new Set();

    #trackPickerPopup (popup) {
        // Also shared with the SDK, whose token handler pins on the same set.
        puter.trackOpenedWindow_?.(popup);
        for ( const open of this.#pickerPopups ) {
            if ( open.closed ) this.#pickerPopups.delete(open);
        }
        // Null when the browser blocked the popup.
        if ( popup ) this.#pickerPopups.add(popup);
    }

    /** What a picker's consent dialog says, when the popup needs a click to open. */
    static #PICKER_CONSENT = {
        'show-open-file-picker': 'This website wants you to choose a file from your Puter account.',
        'show-save-file-picker': 'This website wants to save a file to your Puter account.',
        'show-directory-picker': 'This website wants you to choose a folder from your Puter account.',
    };

    /**
     * Opens a picker's popup window, centered, at the pickers' size. Each one
     * gets its own window name, so `window.open()` never reuses a window
     * another frame on the page opened under a known name.
     */
    #openPickerPopup (url) {
        const w = 700;
        const h = 400;
        const left = (screen.width / 2) - (w / 2);
        const top = (screen.height / 2) - (h / 2);
        const nonce = globalThis.crypto?.randomUUID?.() ??
            `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        return window.open(
            url,
            `puter-picker-${nonce}`,
            `toolbar=no, location=no, directories=no, status=no, menubar=no, scrollbars=no, resizable=no, copyhistory=no, width=${w}, height=${h}, top=${top}, left=${left}`,
        );
    }

    /**
     * Shows a picker on a `web` page. A first-party page one label under the
     * Puter origin that is signed in gets it in a frame over the page; every
     * other page, or a frame that can't serve this user, gets the popup.
     * `onWindow` sees the window that will ask for and answer the picker, with
     * `framed` set for a frame, and may return a function that stops listening
     * to it.
     *
     * @param {Object} opts
     * @param {'show-open-file-picker' | 'show-save-file-picker' | 'show-directory-picker'} opts.action
     * @param {number} opts.msgId
     * @param {string} opts.url - the popup's URL
     * @param {string} opts.title - the frame's accessible name
     * @param {Record<string, string>} [opts.fragment] - the popup parameters the frame needs besides `msg_id`
     * @param {(win: Window | null, how?: { framed: boolean }) => (() => void) | void} [opts.onWindow]
     */
    #showWebPicker ({ action, msgId, url, title, fragment = {}, onWindow }) {
        if ( ! this.#canFrameForUser() ) {
            // window.open() returns synchronously and the popup cannot post
            // back until this function yields, so there is no race.
            const popup = this.#openPickerPopup(url);
            onWindow?.(popup);
            this.#trackPickerPopup(popup);
            return;
        }
        void (async () => {
            if ( await this.#showPickerFrame({ action, msgId, title, fragment, onWindow }) ) return;
            // The click that asked for the picker may have expired by now, so
            // without it the user opens the popup from a consent dialog.
            const launched = (popup) => {
                onWindow?.(popup);
                this.#trackPickerPopup(popup);
            };
            if ( hasUserActivation() ) {
                const popup = this.#openPickerPopup(url);
                if ( popup ) {
                    launched(popup);
                    return;
                }
            }
            let consent = null;
            try {
                consent = PuterDialog.show({
                    message: UIModule.#PICKER_CONSENT[action],
                    onContinue: () => {
                        launched(this.#openPickerPopup(url));
                        consent?.remove();
                    },
                    onCancel: () => {
                        consent?.remove();
                        this.#settleCallback(msgId, PICKER_CANCELLED);
                    },
                });
            } catch {
                // No dialog either; as with a blocked popup, the picker never opens.
            }
        })();
    }

    /** Whether a picker or upgrade can show framed: a signed-in first-party page, not in a frame of another site. */
    #canFrameForUser () {
        return this.env === 'web' &&
            !globalThis.crossOriginIsolated &&
            !!globalThis.document?.body &&
            canFrameGuiEmbed(globalThis.location?.href, puter.defaultGUIOrigin) &&
            ancestorsAllowGuiEmbed(globalThis, puter.defaultGUIOrigin) &&
            !!puter.auth?.isSignedIn?.();
    }

    /**
     * The picker in a frame over the page, for the page's signed-in user. The
     * GUI answers it as it would the popup, through the module's message
     * handler. Resolves false when the popup has to take over.
     *
     * @returns {Promise<boolean>}
     */
    async #showPickerFrame ({ action, msgId, title, fragment, onWindow }) {
        const user = await this.#frameUser();
        if ( ! user ) return false;
        let frame = null;
        let stopListening;
        // The frame only serves this page's own user, so the token it sends
        // with the answer isn't adopted; the page keeps the one it has.
        const closed = await showPopupFrame({
            guiOrigin: puter.defaultGUIOrigin,
            action,
            fragment: { ...fragment, msg_id: String(msgId), user: user.uuid },
            title,
            closed: () => true,
            onMessage: () => {},
            onFrame: (win) => {
                frame = win;
                this.#pickerPopups.add(win);
                stopListening = onWindow?.(win, { framed: true });
            },
        });
        this.#pickerPopups.delete(frame);
        stopListening?.();
        if ( ! closed ) return false;
        // Gone without an answer: dismissed, so it settles as a cancel.
        this.#settleCallback(msgId, PICKER_CANCELLED);
        return true;
    }

    /**
     * The page's signed-in user that a frame is shown for, from the cached
     * whoami when there is one, or null without a uuid.
     *
     * @returns {Promise<{ uuid: string, email_confirmed?: boolean } | null>}
     */
    async #frameUser () {
        const known = await Promise.resolve(puter.whoami ?? puter.whoamiCache_).catch(() => null);
        const user = known?.uuid ? known : await puter.auth.getUser().catch(() => null);
        return typeof user?.uuid === 'string' && user.uuid ? user : null;
    }

    // Whether a message on the window may drive this module.
    #isTrustedMessageSource (e) {
        if ( this.messageTarget ) {
            return e.source === this.messageTarget &&
                e.origin === getGUIOrigin(puter.defaultGUIOrigin);
        }

        // `web` env (a third-party site): there is no host frame to pin. The
        // picker popups we opened post back directly, and always from the GUI
        // origin we opened them on, so that origin is the check. Pin the
        // window too when we can still see it: the picker calls
        // window.close() right after posting, and a discarded browsing
        // context can leave `event.source` null.
        const guiOrigin = getGUIOrigin(puter.defaultGUIOrigin);
        if ( ! guiOrigin || e.origin !== guiOrigin ) return false;
        if ( ! e.source ) return this.#pickerPopups.size > 0;
        return this.#pickerPopups.has(e.source);
    }

    // Replaces boilerplate for most methods: posts a message to the GUI with a unique ID, and sets a callback for it.
    #postMessageWithCallback (name, resolve, args = {}) {
        const msg_id = this.#messageID++;
        this.messageTarget?.postMessage({
            msg: name,
            env: this.env,
            appInstanceID: this.appInstanceID,
            uuid: msg_id,
            ...args,
        }, '*');
        //register callback
        this.#callbackFunctions[msg_id] = (...a) => {
            resolve(...a);
        };
    }

    // Runs and drops the callback waiting on reply `msgId`, if any.
    #settleCallback (msgId, value) {
        const callback = msgId ? this.#callbackFunctions[msgId] : undefined;
        if ( ! callback ) return;
        delete this.#callbackFunctions[msgId];
        callback(value);
    }

    // A cancelled picker leaves its promise pending and settles only
    // `undefinedOnCancel`, with `undefined`.
    #registerPickerCallback (msgId, resolve, undefinedOnCancel) {
        this.#callbackFunctions[msgId] = (result) => {
            if ( result === PICKER_CANCELLED ) {
                undefinedOnCancel.resolve(undefined);
                return;
            }
            undefinedOnCancel.resolve(result);
            resolve(result);
        };
    }

    #postMessageAsync (name, args = {}) {
        return new Promise(resolve => {
            this.#postMessageWithCallback(name, resolve, args);
        });
    }

    #postMessageWithObject (name, value) {
        const dehydrator = this.util.rpc.getDehydrator({
            target: this.messageTarget,
            origin: getGUIOrigin(puter.defaultGUIOrigin),
        });
        this.messageTarget?.postMessage({
            msg: name,
            env: this.env,
            appInstanceID: this.appInstanceID,
            value: dehydrator.dehydrate(value),
        }, '*');
    };

    async #ipc_stub ({
        callback,
        method,
        parameters,
    }) {
        let p, resolve;
        await new Promise(done_setting_resolve => {
            p = new Promise(resolve_ => {
                resolve = resolve_;
                done_setting_resolve();
            });
        });
        const callback_id = this.util.rpc.registerCallback(resolve, this.messageTarget, {
            once: true,
            origin: getGUIOrigin(puter.defaultGUIOrigin),
        });
        this.messageTarget?.postMessage({
            $: 'puter-ipc',
            v: 2,
            appInstanceID: this.appInstanceID,
            env: this.env,
            msg: method,
            parameters,
            uuid: callback_id,
        }, '*');
        const ret = await p;
        if (ret?.$ === 'puter-ipc-error') throw ret.error;
        if ( callback ) callback(ret);
        return ret;
    };

    // Read live off the owning instance rather than copied, so it reflects a
    // sign-in that happens after the module was constructed. UI can't extend
    // PuterModule because it already extends EventListener.
    get authToken () {
        return this.puter.authToken;
    }

    constructor (puter, { appInstanceID, parentInstanceID }) {
        const eventNames = [
            'localeChanged',
            'themeChanged',
            'connection',
            // Surfaced as `puter.notifications.on('click')`.
            'notificationClick',
        ];
        super(eventNames);
        this.#eventNames = eventNames;
        this.puter = puter;
        this.appInstanceID = appInstanceID;
        this.parentInstanceID = parentInstanceID;
        this.appID = puter.appID;
        this.env = puter.env;
        this.util = puter.util;

        if ( this.env === 'app' ) {
            this.messageTarget = window.parent;
        }
        else if ( this.env === 'gui' ) {
            return;
        }

        // Only a Puter window has a desktop to relay to its parent; a website's
        // URL can carry the param too.
        if ( this.parentInstanceID && this.messageTarget ) {
            this.#parentAppConnection = new AppConnection(this.puter, {
                target: this.parentInstanceID,
                usesSDK: true,
                messageTarget: this.messageTarget,
                appInstanceID: this.appInstanceID,
            });
        }

        // Tell the host environment that this app is using the Puter SDK and is ready to receive messages,
        // this will allow the OS to send custom messages to the app
        this.messageTarget?.postMessage({
            msg: 'READY',
            appInstanceID: this.appInstanceID,
        }, '*');

        // When this app's window is focused send a message to the host environment
        (globalThis.document) && window.addEventListener('focus', (e) => {
            this.messageTarget?.postMessage({
                msg: 'windowFocused',
                appInstanceID: this.appInstanceID,
            }, '*');
        });

        // Bind the message event listener to the window
        let lastDraggedOverElement = null;
        const handleMessage = async (e) => {
            if ( ! this.#isTrustedMessageSource(e) ) return;
            if ( ! e.data ) return;
            // `error`
            if ( e.data.error ) {
                console.error(e.data.error);
            }
            // `focus` event
            else if ( e.data.msg && e.data.msg === 'focus' ) {
                window.focus();
            }
            // `click` event
            else if ( e.data.msg && e.data.msg === 'click' ) {
                // Get the element that was clicked on and click it
                const clicked_el = document.elementFromPoint(e.data.x, e.data.y);
                if ( clicked_el !== null )
                {
                    clicked_el.click();
                }
            }
            // `dragover` event based on the `drag` event from the host environment
            else if ( e.data.msg && e.data.msg === 'drag' ) {
                // Get the element being dragged over
                const draggedOverElement = document.elementFromPoint(e.data.x, e.data.y);
                if ( draggedOverElement !== lastDraggedOverElement ) {
                    // If the last element exists and is different from the current, dispatch a dragleave on it
                    if ( lastDraggedOverElement ) {
                        const dragLeaveEvent = new Event('dragleave', {
                            bubbles: true,
                            cancelable: true,
                            clientX: e.data.x,
                            clientY: e.data.y,
                        });
                        lastDraggedOverElement.dispatchEvent(dragLeaveEvent);
                    }
                    // If the current element exists and is different from the last, dispatch dragenter on it
                    if ( draggedOverElement ) {
                        const dragEnterEvent = new Event('dragenter', {
                            bubbles: true,
                            cancelable: true,
                            clientX: e.data.x,
                            clientY: e.data.y,
                        });
                        draggedOverElement.dispatchEvent(dragEnterEvent);
                    }

                    // Update the lastDraggedOverElement
                    lastDraggedOverElement = draggedOverElement;
                }
            }
            // `drop` event
            else if ( e.data.msg && e.data.msg === 'drop' ) {
                if ( lastDraggedOverElement ) {
                    const dropEvent = new CustomEvent('drop', {
                        bubbles: true,
                        cancelable: true,
                        detail: {
                            clientX: e.data.x,
                            clientY: e.data.y,
                            items: e.data.items,
                        },
                    });
                    lastDraggedOverElement.dispatchEvent(dropEvent);

                    // Reset the lastDraggedOverElement
                    lastDraggedOverElement = null;
                }
            }
            // pictureInPictureClosed: the window requestPictureInPicture()
            // opened went away without exitPictureInPicture() — the user
            // closed it, most likely.
            else if ( e.data.msg === 'pictureInPictureClosed' ) {
                const onClose = this.#onPictureInPictureClosed;
                this.#onPictureInPictureClosed = null;
                onClose?.();
            }
            // windowWillClose
            else if ( e.data.msg === 'windowWillClose' ) {
                // If the user has not overridden onWindowClose() then send a message back to the host environment
                // to let it know that it is ok to close the window.
                if ( this.#onWindowClose === undefined ) {
                    this.messageTarget?.postMessage({
                        msg: true,
                        appInstanceID: this.appInstanceID,
                        original_msg_id: e.data.msg_id,
                    }, '*');
                }
                // If the user has overridden onWindowClose() then send a message back to the host environment
                // to let it know that it is NOT ok to close the window. Then execute onWindowClose() and the user will
                // have to manually close the window.
                else {
                    this.messageTarget?.postMessage({
                        msg: false,
                        appInstanceID: this.appInstanceID,
                        original_msg_id: e.data.msg_id,
                    }, '*');
                    this.#onWindowClose();
                }
            }
            // itemsOpened
            else if ( e.data.msg === 'itemsOpened' ) {
                // If the user has not overridden onItemsOpened() then only send a message back to the host environment
                if ( this.#onItemsOpened === undefined ) {
                    this.messageTarget?.postMessage({
                        msg: true,
                        appInstanceID: this.appInstanceID,
                        original_msg_id: e.data.msg_id,
                    }, '*');
                }
                // If the user has overridden onItemsOpened() then send a message back to the host environment
                // and execute onItemsOpened()
                else {
                    this.messageTarget?.postMessage({
                        msg: false,
                        appInstanceID: this.appInstanceID,
                        original_msg_id: e.data.msg_id,
                    }, '*');

                    let items = [];
                    if ( e.data.items.length > 0 ) {
                        for ( let index = 0; index < e.data.items.length; index++ )
                        {
                            items.push(new FSItem(e.data.items[index]));
                        }
                    }
                    this.#onItemsOpened(items);
                }
            }
            // getAppDataSucceeded
            else if ( e.data.msg === 'getAppDataSucceeded' ) {
                let appDataItem = new FSItem(e.data.item);
                this.#settleCallback(e.data.original_msg_id, appDataItem);
            }
            // instancesOpenSucceeded
            else if ( e.data.msg === 'instancesOpenSucceeded' ) {
                this.#settleCallback(e.data.original_msg_id, e.data.instancesOpen);
            }
            // readAppDataFileSucceeded
            else if ( e.data.msg === 'readAppDataFileSucceeded' ) {
                let appDataItem = new FSItem(e.data.item);
                this.#settleCallback(e.data.original_msg_id, appDataItem);
            }
            // readAppDataFileFailed
            else if ( e.data.msg === 'readAppDataFileFailed' ) {
                this.#settleCallback(e.data.original_msg_id, null);
            }
            // Determine if this is a response to a previous message and if so, is there
            // a callback function for this message? if answer is yes to both then execute the callback
            else if ( e.data.original_msg_id !== undefined && this.#callbackFunctions[e.data.original_msg_id] ) {
                if ( e.data.msg === 'fileOpenPicked' ) {
                    // 1 item returned
                    if ( e.data.items.length === 1 ) {
                        this.#callbackFunctions[e.data.original_msg_id](new FSItem(e.data.items[0]));
                    }
                    // multiple items returned
                    else if ( e.data.items.length > 1 ) {
                        // multiple items returned
                        let items = [];
                        for ( let index = 0; index < e.data.items.length; index++ )
                        {
                            items.push(new FSItem(e.data.items[index]));
                        }
                        this.#callbackFunctions[e.data.original_msg_id](items);
                    }
                }
                else if ( e.data.msg === 'directoryPicked' ) {
                    // 1 item returned
                    if ( e.data.items.length === 1 ) {
                        this.#callbackFunctions[e.data.original_msg_id](new FSItem({
                            uid: e.data.items[0].uid,
                            name: e.data.items[0].fsentry_name,
                            path: e.data.items[0].path,
                            readURL: e.data.items[0].read_url,
                            writeURL: e.data.items[0].write_url,
                            metadataURL: e.data.items[0].metadata_url,
                            isDirectory: true,
                            size: e.data.items[0].fsentry_size,
                            accessed: e.data.items[0].fsentry_accessed,
                            modified: e.data.items[0].fsentry_modified,
                            created: e.data.items[0].fsentry_created,
                        }));
                    }
                    // multiple items returned
                    else if ( e.data.items.length > 1 ) {
                        // multiple items returned
                        let items = [];
                        for ( let index = 0; index < e.data.items.length; index++ )
                        {
                            items.push(new FSItem(e.data.items[index]));
                        }
                        this.#callbackFunctions[e.data.original_msg_id](items);
                    }
                }
                else if ( e.data.msg === 'colorPicked' ) {
                    // execute callback
                    this.#callbackFunctions[e.data.original_msg_id](e.data.color);
                }
                else if ( e.data.msg === 'fontPicked' ) {
                    // execute callback
                    this.#callbackFunctions[e.data.original_msg_id](e.data.font);
                }
                else if ( e.data.msg === 'alertResponded' ) {
                    // execute callback
                    this.#callbackFunctions[e.data.original_msg_id](e.data.response);
                }
                else if ( e.data.msg === 'promptResponded' ) {
                    // execute callback
                    this.#callbackFunctions[e.data.original_msg_id](e.data.response);
                }
                else if ( e.data.msg === 'notificationShown' ) {
                    this.#callbackFunctions[e.data.original_msg_id](e.data.uid);
                }
                else if ( e.data.msg === 'languageReceived' ) {
                    // execute callback
                    this.#callbackFunctions[e.data.original_msg_id](e.data.language);
                }
                else if ( e.data.msg === 'fileSaved' ) {
                    // execute callback
                    this.#callbackFunctions[e.data.original_msg_id](new FSItem(e.data.saved_file));
                }
                else if ( PICKER_CANCEL_MSGS.has(e.data.msg) ) {
                    this.#callbackFunctions[e.data.original_msg_id](PICKER_CANCELLED);
                }
                else {
                    // execute callback
                    this.#callbackFunctions[e.data.original_msg_id](e.data);
                }

                //remove this callback function since it won't be needed again
                delete this.#callbackFunctions[e.data.original_msg_id];
            }
            // Item Watch response
            else if ( e.data.msg === 'itemChanged' && e.data.data && e.data.data.uid ) {
                //excute callback
                if ( this.itemWatchCallbackFunctions[e.data.data.uid] && typeof this.itemWatchCallbackFunctions[e.data.data.uid] === 'function' )
                {
                    this.itemWatchCallbackFunctions[e.data.data.uid](e.data.data);
                }
            }
            // Broadcasts
            else if ( e.data.msg === 'broadcast' ) {
                const { name, data } = e.data;
                if ( ! this.#eventNames.includes(name) ) {
                    return;
                }
                this.emit(name, data);
                this.#lastBroadcastValue.set(name, data);
            }
            else if ( e.data.msg === 'connection' ) {
                e.data.usesSDK = true; // we can safely assume this
                const conn = AppConnection.from(e.data, this.puter, {
                    messageTarget: this.messageTarget,
                    appInstanceID: this.appInstanceID,
                });
                const accept = value => {
                    this.messageTarget?.postMessage({
                        $: 'connection-resp',
                        connection: e.data.appInstanceID,
                        accept: true,
                        value,
                    }, '*');
                };
                const reject = value => {
                    this.messageTarget?.postMessage({
                        $: 'connection-resp',
                        connection: e.data.appInstanceID,
                        accept: false,
                        value,
                    }, '*');
                };
                this.emit('connection', {
                    conn, accept, reject,
                });
            }
        };
        // Nothing awaits a message listener, so a throw would only surface as
        // an unhandled rejection.
        (globalThis.document) && window.addEventListener('message', async (e) => {
            try {
                await handleMessage(e);
            } catch (err) {
                console.error(err);
            }
        });

        // We need to send the mouse position to the host environment
        // This is important since a lot of UI elements depend on the mouse position (e.g. ContextMenus, Tooltips, etc.)
        // and the host environment needs to know the mouse position to show these elements correctly.
        // The host environment can't just get the mouse position since when the mouse is over an iframe it
        // will not be able to get the mouse position. So we need to send the mouse position to the host environment.
        globalThis.document?.addEventListener('mousemove', async (event) => {
            // Get the mouse position from the event object
            this.mouseX = event.clientX;
            this.mouseY = event.clientY;

            // send the mouse position to the host environment
            this.messageTarget?.postMessage({
                msg: 'mouseMoved',
                appInstanceID: this.appInstanceID,
                x: this.mouseX,
                y: this.mouseY,
            }, '*');
        });

        // click
        globalThis.document?.addEventListener('click', async (event) => {
            // Get the mouse position from the event object
            this.mouseX = event.clientX;
            this.mouseY = event.clientY;

            // send the mouse position to the host environment
            this.messageTarget?.postMessage({
                msg: 'mouseClicked',
                appInstanceID: this.appInstanceID,
                x: this.mouseX,
                y: this.mouseY,
            }, '*');
        });
    }

    /**
     * Registers a function to run when the window is about to close. Not
     * called when the app exits through `puter.exit()`.
     *
     * @param {() => void} callback
     * @returns {void}
     */
    onWindowClose (callback) {
        this.#onWindowClose = callback;
    };

    /**
     * Registers a handler for items this app was launched with.
     *
     * @deprecated Also fires when items are dropped on the app; handle the
     * `drop` event instead.
     * @param {(items: FSItem[]) => void} callback
     * @returns {void}
     */
    /**
     * The item the app was launched with, read from the `puter.item.*` URL
     * params the host appends (or, in a tab the GUI opened, the same params
     * it handed over), or null when there is none.
     *
     * @returns {FSItem|null}
     */
    #launchItem () {
        let URLParams = this.#launchParams;
        if ( !hasLaunchItemParams(URLParams) && puter.openerLaunchItem_ ) {
            URLParams = puter.openerLaunchItem_;
        }
        if ( ! hasLaunchItemParams(URLParams) ) {
            return null;
        }
        let fpath = URLParams.get('puter.item.path');
        if ( !fpath.startsWith('~/') && !fpath.startsWith('/') ) {
            fpath = `~/${fpath}`;
        }
        return new FSItem({
            name: URLParams.get('puter.item.name'),
            path: fpath,
            uid: URLParams.get('puter.item.uid'),
            is_dir: URLParams.get('puter.item.is_dir') === 'true',
            readURL: URLParams.get('puter.item.read_url'),
            writeURL: URLParams.get('puter.item.write_url'),
            metadataURL: URLParams.get('puter.item.metadata_url'),
            size: URLParams.get('puter.item.size'),
            accessed: URLParams.get('puter.item.accessed'),
            modified: URLParams.get('puter.item.modified'),
            created: URLParams.get('puter.item.created'),
        });
    }

    /**
     * Calls `callback` with the launch item, once a tab the GUI opened has
     * received it. Nothing when the app wasn't launched with one.
     *
     * @param {(items: FSItem[]) => void} callback
     */
    #withLaunchItem (callback) {
        const deliver = () => {
            const launchItem = this.#launchItem();
            if ( launchItem ) {
                callback([launchItem]);
            }
        };
        if ( puter.openerLaunch_ ) {
            puter.openerLaunch_.then(deliver);
        } else {
            deliver();
        }
    }

    onItemsOpened (callback) {
        // DEPRECATED - this is also called when items are dropped on the app, which in new versions should be handled
        // with the 'drop' event.
        // Check if a file was opened with this app, i.e. check URL parameters of window/iframe
        // Even though the file has been opened when the app is launched, we need to wait for the onItemsOpened callback to be set
        // before we can call it. This is why we need to check the URL parameters here.
        // This should also be done only the very first time the callback is set (hence the if(!this.#onItemsOpened) check) since
        // the URL parameters will be checked every time the callback is set which can cause problems if the callback is set multiple times.
        if ( ! this.#onItemsOpened ) {
            this.#withLaunchItem(callback);
        }

        this.#onItemsOpened = callback;
    };

    // Check if the app was launched with items
    // This is useful for apps that are launched with items (e.g. when a file is opened with the app)
    /**
     * Whether the app was launched to open one or more items — by
     * double-clicking a file, the 'Open With…' menu, and so on.
     *
     * @returns {boolean}
     */
    wasLaunchedWithItems () {
        const URLParams = this.#launchParams;
        if ( hasLaunchItemParams(URLParams) || puter.openerLaunchItem_ ) {
            return true;
        }
        // A tab the GUI opened marks an opened item with its uid alone; the
        // rest is still on its way from the GUI.
        return !!puter.openerLaunch_ && URLParams.has('puter.item.uid');
    };

    /**
     * Registers a handler called with the items the app was launched with,
     * each a file or a directory.
     *
     * @param {(items: FSItem[]) => void} callback
     * @returns {void}
     */
    onLaunchedWithItems (callback) {
        // Check if a file was opened with this app, i.e. check URL parameters of window/iframe
        // Even though the file has been opened when the app is launched, we need to wait for the onLaunchedWithItems callback to be set
        // before we can call it. This is why we need to check the URL parameters here.
        // This should also be done only the very first time the callback is set (hence the if(!this.#onLaunchedWithItems) check) since
        // the URL parameters will be checked every time the callback is set which can cause problems if the callback is set multiple times.
        if ( ! this.#onLaunchedWithItems ) {
            this.#withLaunchItem(callback);
        }

        this.#onLaunchedWithItems = callback;
    };

    /**
     * Walks the user through confirming their email: a temporary account is
     * saved first, then the user enters the code sent to their address.
     * Resolves once they're done, or right away when the email is already
     * confirmed.
     *
     * Inside an app the desktop shows it. On a signed-in first-party page one
     * label under the Puter origin, it shows in a frame over the page, and
     * `response` is false when the frame can't show it. Anywhere else the
     * promise never settles, since a website has no desktop to ask.
     *
     * @returns {Promise<import('../lib/types.js').EmailConfirmationResult>}
     */
    requestEmailConfirmation () {
        if ( this.#canFrameForUser() ) return this.#showEmailConfirmationFrame();
        return new Promise((resolve) => {
            this.#postMessageWithCallback('requestEmailConfirmation', resolve, { });
        });
    };

    /**
     * The email confirmation in a frame over the page, for the page's
     * signed-in user. A call made while one is showing settles with it, and
     * an email the page already knows is confirmed resolves without one.
     *
     * @returns {Promise<import('../lib/types.js').EmailConfirmationResult>}
     */
    #showEmailConfirmationFrame () {
        if ( this.#emailConfirmationFrame ) return this.#emailConfirmationFrame;
        this.#emailConfirmationFrame = (async () => {
            try {
                const user = await this.#frameUser();
                // A confirmed email never goes back to unconfirmed, so this
                // skips the loading scrim the frame would show while it boots.
                if ( user?.email_confirmed === true ) return { response: true };
                const framed = user && await showPopupFrame({
                    guiOrigin: puter.defaultGUIOrigin,
                    action: 'request-email-confirmation',
                    fragment: { user: user.uuid },
                    title: 'Confirm your email',
                    closed: (data) => ({ response: data?.confirmed === true }),
                    onMessage: () => {},
                });
                // The page's cached whoami still reads it as unconfirmed,
                // and would frame the next call too.
                if ( framed?.response ) user.email_confirmed = true;
                return framed || { response: false };
            } finally {
                this.#emailConfirmationFrame = null;
            }
        })();
        return this.#emailConfirmationFrame;
    }

    /**
     * Asks the desktop to walk the user through clearing an account
     * verification gate (a 403 `*_required` code — email confirmation, phone
     * verification, or card verification). Resolves `true` once the gate is
     * cleared, `false` otherwise.
     *
     * @internal
     * @param {string} code - The gate's error code.
     * @param {{ factors?: string[] }} [details] - What the server said about
     *   the gate. `factors` is present when a route asked for a verified
     *   factor rather than the account being flagged: the verifications it
     *   accepts, in the order to offer them.
     * @returns {Promise<boolean>}
     */
    requestVerificationGate (code, details = {}) {
        return new Promise((resolve) => {
            this.#postMessageWithCallback('requestVerificationGate', resolve, { code, ...details });
        }).then((res) => res?.response === true);
    };

    /**
     * Shows an alert dialog, blocking the parent window until the user picks a
     * button. Resolves to that button's `value`, or its `label` when no value
     * is set. `callback` is vestigial and never invoked.
     *
     * @param {string} [message]
     * @param {AlertButton[]} [buttons]
     * @param {AlertOptions} [options]
     * @param {unknown} [callback] ignored
     * @returns {Promise<string>}
     */
    alert (message, buttons, options, callback) {
        if ( this.messageTarget ) {
            return new Promise((resolve) => {
                this.#postMessageWithCallback('ALERT', resolve, { message, buttons, options });
            });
        }
        // Standalone fallback: render web component
        return new Promise((resolve) => {
            const el = document.createElement('puter-alert');
            el.setAttribute('message', message || '');
            el.buttons = buttons;
            el.options = options;
            el.addEventListener('response', (e) => resolve(e.detail));
            document.body.appendChild(el);
            el.open();
        });
    };

    /**
     * Resolves to the instances of this app that are currently open.
     * `callback` is vestigial and never invoked.
     *
     * @param {unknown} [callback] ignored
     * @returns {Promise<unknown>}
     */
    instancesOpen (callback) {
        return new Promise((resolve) => {
            this.#postMessageWithCallback('getInstancesOpen', resolve, { });
        });
    };

    /**
     * Shows a dialog for sharing a link to social platforms, resolving once it
     * is open. `callback` is vestigial and never invoked.
     *
     * @param {string} url
     * @param {string} [message] prefilled post text, where the platform supports it
     * @param {{ left?: number, top?: number }} [options] dialog position; both default to 0
     * @param {unknown} [callback] ignored
     * @returns {Promise<unknown>}
     */
    socialShare (url, message, options, callback) {
        return new Promise((resolve) => {
            this.#postMessageWithCallback('socialShare', resolve, { url, message, options });
        });
    };

    /**
     * Shows a prompt dialog, blocking the parent window until the user
     * responds. Resolves to the entered value, or `false` if they cancel.
     * `callback` is vestigial and never invoked.
     *
     * @param {string} [message]
     * @param {string} [placeholder]
     * @param {{ defaultValue?: string }} [options]
     * @param {unknown} [callback] ignored
     * @returns {Promise<string | false>}
     */
    prompt (message, placeholder, options, callback) {
        if ( this.messageTarget ) {
            return new Promise((resolve) => {
                this.#postMessageWithCallback('PROMPT', resolve, { message, placeholder, options });
            });
        }
        // Standalone fallback: render web component
        return new Promise((resolve) => {
            const el = document.createElement('puter-prompt');
            if ( message ) el.setAttribute('message', message);
            if ( placeholder ) el.setAttribute('placeholder', placeholder);
            if ( options?.defaultValue ) el.setAttribute('default-value', options.defaultValue);
            el.options = options;
            el.addEventListener('response', (e) => resolve(e.detail));
            document.body.appendChild(el);
            el.open();
        });
    };

    /**
     * Shows a desktop notification. Resolves to its uid.
     *
     * @param {NotificationOptions} [options]
     * @returns {Promise<string>}
     */
    notify (options) {
        if ( this.messageTarget ) {
            return new Promise((resolve) => {
                const normalized = { ...(options ?? {}) };
                if ( normalized.roundIcon !== undefined && normalized.round_icon === undefined ) {
                    normalized.round_icon = normalized.roundIcon;
                }
                this.#postMessageWithCallback('showNotification', resolve, { options: normalized });
            });
        }
        // Standalone fallback: render web component
        return new Promise((resolve) => {
            const opts = options ?? {};
            const el = document.createElement('puter-notification');
            if ( opts.title ) el.setAttribute('title', opts.title);
            if ( opts.text ) el.setAttribute('text', opts.text);
            if ( opts.icon ) el.setAttribute('icon', opts.icon);
            if ( opts.type ) el.setAttribute('type', opts.type);
            if ( opts.round_icon || opts.roundIcon ) el.setAttribute('round-icon', '');
            if ( opts.duration !== undefined ) el.setAttribute('duration', String(opts.duration));
            el.addEventListener('close', () => resolve(opts.uid || null));
            document.body.appendChild(el);
            resolve(opts.uid || null);
        });
    };

    /**
     * Shows a directory picker over the user's Puter storage. Resolves to one
     * `FSItem`, or an array of them when multiple selection is allowed. The
     * returned promise also carries `undefinedOnCancel`, which resolves to
     * `undefined` instead of staying pending when the user cancels.
     *
     * @param {{ multiple?: boolean }} [options]
     * @param {(value: FSItem | FSItem[]) => void} [callback]
     * @returns {CancelAwarePromise<FSItem | FSItem[]>}
     */
    showDirectoryPicker (options, callback) {
        const undefinedOnCancel = createDeferred();
        const resolveOnlyPromise = new Promise((resolve, reject) => {
            if ( ! globalThis.open ) {
                return reject('This API is not compatible in Web Workers.');
            }

            const msg_id = this.#messageID++;
            if ( this.env === 'app' ) {
                this.messageTarget?.postMessage({
                    msg: 'showDirectoryPicker',
                    appInstanceID: this.appInstanceID,
                    uuid: msg_id,
                    options: options,
                    env: this.env,
                }, '*');
            } else {
                this.#showWebPicker({
                    action: 'show-directory-picker',
                    msgId: msg_id,
                    url: `${puter.defaultGUIOrigin}/action/show-directory-picker?embedded_in_popup=true&msg_id=${msg_id}&appInstanceID=${this.appInstanceID}&env=${this.env}&options=${JSON.stringify(options)}`,
                    title: 'Puter: Open Directory',
                });
            }

            this.#registerPickerCallback(msg_id, resolve, undefinedOnCancel);
        });
        resolveOnlyPromise.undefinedOnCancel = undefinedOnCancel.promise;
        return resolveOnlyPromise;
    };

    /**
     * Shows a file picker over the user's Puter storage. Resolves to one
     * `FSItem`, or an array of them when multiple selection is allowed. The
     * returned promise also carries `undefinedOnCancel`, which resolves to
     * `undefined` instead of staying pending when the user cancels.
     *
     * @param {{ multiple?: boolean, accept?: string }} [options]
     * @param {(value: FSItem | FSItem[]) => void} [callback]
     * @returns {CancelAwarePromise<FSItem | FSItem[]>}
     */
    showOpenFilePicker (options, callback) {
        const undefinedOnCancel = createDeferred();
        const resolveOnlyPromise = new Promise((resolve, reject) => {
            if ( ! globalThis.open ) {
                return reject('This API is not compatible in Web Workers.');
            }

            const msg_id = this.#messageID++;

            if ( this.env === 'app' ) {
                this.messageTarget?.postMessage({
                    msg: 'showOpenFilePicker',
                    appInstanceID: this.appInstanceID,
                    uuid: msg_id,
                    options: options ?? {},
                    env: this.env,
                }, '*');
            } else {
                this.#showWebPicker({
                    action: 'show-open-file-picker',
                    msgId: msg_id,
                    url: `${puter.defaultGUIOrigin}/action/show-open-file-picker?embedded_in_popup=true&msg_id=${msg_id}&appInstanceID=${this.appInstanceID}&env=${this.env}&options=${JSON.stringify(options ?? {})}`,
                    title: 'Puter: Open File',
                    fragment: { options: JSON.stringify(options ?? {}) },
                });
            }
            this.#registerPickerCallback(msg_id, resolve, undefinedOnCancel);
        });
        resolveOnlyPromise.undefinedOnCancel = undefinedOnCancel.promise;
        return resolveOnlyPromise;
    };

    /**
     * @overload
     * @param {string} [defaultFont]
     * @returns {Promise<{ fontFamily: string } | false | null>}
     */
    /**
     * @overload
     * @param {FontPickerOptions & { default?: string, defaultValue?: string }} [options]
     * @returns {Promise<{ fontFamily: string } | false | null>}
     */
    /**
     * Shows a font picker. Resolves to the chosen font, or to `false` inside a
     * Puter app and `null` on a website when the user closes the picker without
     * choosing. Accepts either a default font name or an options object.
     * `default` and `defaultValue` are legacy aliases for `defaultFont`;
     * `defaultValue` wins over `defaultFont`, which wins over `default`.
     *
     * @param {string | (FontPickerOptions & { default?: string, defaultValue?: string })} [options]
     * @returns {Promise<{ fontFamily: string } | false | null>}
     */
    showFontPicker (options) {
        if ( this.messageTarget ) {
            return new Promise((resolve) => {
                this.#postMessageWithCallback('showFontPicker', resolve, { options: options ?? {} });
            });
        }
        // Standalone fallback: render web component
        return new Promise((resolve) => {
            const opts = typeof options === 'string' ? { defaultFont: options } : (options ?? {});
            const el = document.createElement('puter-font-picker');
            const defaultFont = opts.defaultValue || opts.defaultFont || opts.default || 'System UI';
            el.setAttribute('default-font', defaultFont);
            el.addEventListener('response', (e) => resolve(e.detail));
            document.body.appendChild(el);
            el.open();
        });
    };

    /**
     * Shows a color picker. Resolves to the chosen color as a lowercase
     * 6-digit hex string (`#rrggbb`), or `null` if the user cancels. Accepts
     * either a default color or an options object. `default` and
     * `defaultValue` are legacy aliases for `defaultColor`.
     *
     * @param {string | (ColorPickerOptions & { default?: string, defaultValue?: string })} [options]
     * @returns {Promise<string | null>}
     */
    showColorPicker (options) {
        if ( this.messageTarget ) {
            return new Promise((resolve) => {
                this.#postMessageWithCallback('showColorPicker', resolve, { options: options ?? {} });
            });
        }
        // Standalone fallback: render web component
        return new Promise((resolve) => {
            const opts = typeof options === 'string' ? { defaultColor: options } : (options ?? {});
            const el = document.createElement('puter-color-picker');
            const defaultColor = opts.defaultValue || opts.defaultColor || opts.default || '#3b82f6';
            el.setAttribute('default-color', defaultColor);
            el.addEventListener('response', (e) => resolve(e.detail));
            document.body.appendChild(el);
            el.open();
        });
    };

    /**
     * Floats a page of this app in a picture-in-picture window: a small
     * always-on-top window that stays in view while the user works in other
     * windows or tabs.
     *
     * Browsers only let a top-level page open a Document Picture-in-Picture
     * window, and an app runs in an iframe, so the desktop opens it on the
     * app's behalf and loads `url` in it. The page must come from this
     * app's own origin. Inside it, the app's main frame is one of
     * `window.parent.opener.frames` — probe them in a try/catch, since the
     * others belong to other origins and throw — so the two can share
     * objects directly, a MediaStream (which postMessage cannot carry)
     * included. BroadcastChannel works between them too.
     *
     * Call it from a user gesture; browsers refuse otherwise. One window
     * per app: asking again replaces the one that is up.
     *
     * @param {{url: string, width?: number, height?: number, onClose?: () => void}} options
     *   `url` is resolved against the app's own page. `width`/`height` size
     *   the window in CSS pixels (the browser may clamp them). `onClose`
     *   runs when the window goes away other than through
     *   {@link exitPictureInPicture} — the user closing it, typically.
     * @returns {Promise<void>} resolves once the window is up. Rejects with
     *   an error named as the DOM would name it: `NotSupportedError` (no
     *   Document PiP in this browser, or not running as a desktop app),
     *   `NotAllowedError` (no user gesture), `SecurityError` (`url` is not
     *   this app's origin), `TypeError` (`url` is not a URL).
     */
    async requestPictureInPicture ({ url, width, height, onClose } = {}) {
        if ( this.env !== 'app' ) {
            throw pipError('NotSupportedError', 'requestPictureInPicture() is only available to apps running on the Puter desktop.');
        }
        let href;
        try {
            href = new URL(String(url), globalThis.location?.href).href;
        } catch {
            throw pipError('TypeError', '`url` must be a URL.');
        }
        const result = await this.#ipc_stub({
            method: 'requestPictureInPicture',
            parameters: { url: href, width, height },
        });
        if ( ! result?.ok ) {
            throw pipError(result?.error?.name ?? 'NotAllowedError',
                result?.error?.message ?? 'Could not open a picture-in-picture window.');
        }
        this.#onPictureInPictureClosed = typeof onClose === 'function' ? onClose : null;
    }

    /**
     * Closes the picture-in-picture window opened with
     * {@link requestPictureInPicture}, if one is up. Its `onClose` does not
     * run for this — you asked.
     *
     * @returns {Promise<boolean>} whether there was a window to close
     */
    async exitPictureInPicture () {
        if ( this.env !== 'app' ) return false;
        this.#onPictureInPictureClosed = null;
        const result = await this.#ipc_stub({
            method: 'exitPictureInPicture',
            parameters: {},
        });
        return result?.wasOpen === true;
    }

    /**
     * Asks the desktop to show its upgrade flow. `details` say what was
     * refused and why, so the desktop can explain the suggestion; the SDK
     * fills them in when a call is refused for want of credit, a plan, or
     * storage.
     *
     * On a signed-in first-party page one label under the Puter origin, the
     * upgrade shows in a frame over the page instead, and the promise
     * resolves once it closes. When the frame can't show it, the upgrade
     * opens in a new tab and the promise resolves `{ upgraded: false }`.
     * Anywhere else the promise never settles: the desktop doesn't answer an
     * app, and a website has no desktop to ask.
     *
     * @param {import('../lib/types.js').UpgradeRequestDetails} [details]
     * @returns {Promise<import('../lib/types.js').UpgradeResult>}
     */
    requestUpgrade (details) {
        const { reason, method, message } = details ?? {};
        if ( this.canShowUpgradeFrame_() ) return this.#showUpgradeFrame({ reason, method });
        return new Promise((resolve) => {
            this.#postMessageWithCallback('requestUpgrade', resolve, { reason, method, message });
        });
    };

    /**
     * Shows the upgrade flow for a button on the page, with no refused call
     * behind it. On a signed-in first-party page it shows as
     * {@link requestUpgrade} does there. On any other website it opens on the
     * dashboard in a new tab and the promise resolves `{ upgraded: false }`.
     *
     * @internal
     * @returns {Promise<import('../lib/types.js').UpgradeResult>}
     */
    showUpgrade_ () {
        if ( this.canShowUpgradeFrame_() ) return this.#showUpgradeFrame({});
        return this.#openUpgradeTab(upgradeUrl({ appID: appIDOf(puter), user: puter.whoami })).then(() => ({ upgraded: false }));
    }

    /**
     * Calls `listener` each time an upgrade shown in a frame over the page
     * gives the page's user a plan, after their cached whoami reads
     * `subscribed: true`.
     *
     * @internal
     * @param {() => void} listener
     * @returns {() => void} removes the listener
     */
    onUpgraded_ (listener) {
        this.#upgradeListeners.add(listener);
        return () => {
            this.#upgradeListeners.delete(listener);
        };
    }

    /**
     * Whether {@link requestUpgrade} shows the upgrade in a frame over this page.
     *
     * @internal
     * @returns {boolean}
     */
    canShowUpgradeFrame_ () {
        return this.#canFrameForUser();
    }

    /**
     * Whether {@link requestUpgrade} is showing the upgrade in a frame, about
     * to, or asking to open it in a tab instead.
     *
     * @internal
     * @returns {boolean}
     */
    upgradeFrameShowing_ () {
        return this.#upgradeFrame !== null;
    }

    /**
     * The upgrade in a frame over the page, for the page's signed-in user, or
     * in a new tab when the frame can't show it. A call made while one is
     * showing settles with it, so a payment in progress isn't replaced, and
     * one made while the top-up shows resolves `{ upgraded: false }` once
     * that closes.
     *
     * @param {{ reason?: string, method?: string }} details
     * @returns {Promise<import('../lib/types.js').UpgradeResult>}
     */
    #showUpgradeFrame ({ reason, method }) {
        if ( this.#upgradeFrame ) return this.#upgradeFrame;
        // A second full-page frame would cover the top-up, and a payment in it.
        if ( this.#topUpFrame ) {
            const notUpgraded = () => ({ upgraded: false });
            return this.#topUpFrame.then(notUpgraded, notUpgraded);
        }
        this.#upgradeFrame = (async () => {
            try {
                const user = await this.#frameUser();
                const framed = user && await showPopupFrame({
                    guiOrigin: puter.defaultGUIOrigin,
                    action: 'upgrade',
                    fragment: {
                        user: user.uuid,
                        ...(reason ? { reason } : {}),
                        ...(method ? { method } : {}),
                    },
                    title: 'Upgrade',
                    closed: (data) => ({ upgraded: data?.upgraded === true }),
                    onMessage: () => {},
                });
                // The page's cached whoami still reads it as having no plan,
                // which is what the user menu reads the plan from.
                if ( framed?.upgraded ) {
                    user.subscribed = true;
                    for ( const listener of [...this.#upgradeListeners] ) {
                        try {
                            listener();
                        } catch (e) {
                            console.error(e);
                        }
                    }
                }
                if ( framed ) return framed;
                await this.#openUpgradeTab(upgradeUrl({ reason, method, appID: appIDOf(puter), user }));
                return { upgraded: false };
            } finally {
                this.#upgradeFrame = null;
            }
        })();
        return this.#upgradeFrame;
    }

    /**
     * Whether {@link showTopUp_} is showing the top-up in a frame, about to,
     * or asking to open it in a tab instead.
     *
     * @internal
     * @returns {boolean}
     */
    topUpShowing_ () {
        return this.#topUpFrame !== null;
    }

    /**
     * Shows the top-up flow, where a user with a plan buys add-on credit. On
     * a signed-in first-party page one label under the Puter origin, it shows
     * in a frame over the page, and the promise resolves once it closes. When
     * the frame can't show it, and on any other website, it opens on the
     * dashboard in a new tab and the promise resolves `{ toppedUp: false }`.
     * A call made while one is showing settles with it, so a payment in
     * progress isn't replaced.
     *
     * @internal
     * @returns {Promise<{ toppedUp: boolean }>}
     */
    showTopUp_ () {
        if ( this.#topUpFrame ) return this.#topUpFrame;
        const showing = (async () => {
            // Not awaited where no frame can show, so the tab opens within the click.
            const user = this.#canFrameForUser() ? await this.#frameUser() : null;
            const framed = user && await showPopupFrame({
                guiOrigin: puter.defaultGUIOrigin,
                action: 'top-up',
                fragment: { user: user.uuid },
                title: 'Add credits',
                closed: (data) => ({ toppedUp: data?.toppedUp === true }),
                onMessage: () => {},
            });
            if ( framed ) return framed;
            await this.#openUpgradeTab(topUpUrl(puter.defaultGUIOrigin, appIDOf(puter), user ?? puter.whoami), 'This website wants to open the Puter top-up page.');
            return { toppedUp: false };
        })();
        this.#topUpFrame = showing;
        // Cleared from outside: the steps above can fail before their first
        // await, which is before the field is set.
        const done = () => {
            if ( this.#topUpFrame === showing ) this.#topUpFrame = null;
        };
        showing.then(done, done);
        return showing;
    }

    /**
     * Opens the upgrade or top-up page in a new tab. The click that asked for
     * it may have expired by now, so without it the user opens it from a
     * consent dialog. Resolves once the tab opens or the user answers the dialog.
     *
     * @param {string} url
     * @param {string} [message] - what the consent dialog asks
     * @returns {Promise<void>}
     */
    #openUpgradeTab (url, message = 'This website wants to open the Puter upgrade page.') {
        if ( hasUserActivation() && window.open(url, '_blank') ) return Promise.resolve();
        return new Promise((resolve) => {
            let consent = null;
            const answered = () => {
                consent?.remove();
                resolve();
            };
            try {
                consent = PuterDialog.show({
                    message,
                    onContinue: () => {
                        window.open(url, '_blank');
                        answered();
                    },
                    onCancel: answered,
                });
            } catch {
                // No dialog either; as with a blocked tab, the page never opens.
                resolve();
            }
        });
    }

    /**
     * Shows a picker for choosing where to save a file, and saves `content`
     * there. Resolves to the saved `FSItem`; if the user cancels, the promise
     * stays pending (use `undefinedOnCancel` on it to resolve instead).
     *
     * @param {unknown} [content] the data to write; a URL to fetch when `type` is 'url',
     *   or the path of an existing file when 'move' or 'copy'
     * @param {string} [suggestedName] name to prefill in the dialog
     * @param {'url' | 'move' | 'copy'} [type] how `content` is read; inferred as 'url' for a URL
     * @returns {CancelAwarePromise<FSItem>}
     */
    showSaveFilePicker (content, suggestedName, type) {
        const undefinedOnCancel = createDeferred();
        const resolveOnlyPromise = new Promise((resolve, reject) => {
            if ( ! globalThis.open ) {
                return reject('This API is not compatible in Web Workers.');
            }

            const msg_id = this.#messageID++;
            if ( !type && Object.prototype.toString.call(content) === '[object URL]' ) {
                type = 'url';
            }
            const url = type === 'url' ? content.toString() : undefined;
            const source_path = ['move', 'copy'].includes(type) ? content : undefined;

            if ( this.env === 'app' ) {
                this.messageTarget?.postMessage({
                    msg: 'showSaveFilePicker',
                    appInstanceID: this.appInstanceID,
                    content: url ? undefined : content,
                    save_type: type,
                    url,
                    source_path,
                    suggestedName: suggestedName ?? '',
                    env: this.env,
                    uuid: msg_id,
                }, '*');
            } else {
                // Create a Blob from your binary data
                let blob = new Blob([content], { type: 'application/octet-stream' });

                // Create an object URL for the Blob
                let objectUrl = URL.createObjectURL(blob);

                // Only hand the file content to the Puter GUI window that shows
                // the picker (its popup, or its frame on a first-party page).
                // Without this, any framing parent or sibling iframe could post
                // { msg: 'sendMeFileData' } and receive the content the page meant to save.
                // A frame that reloads asks again, so it's answered until it
                // closes; a popup is answered once.
                const sendFileDataTo = (picker, { framed = false } = {}) => {
                    const onSendMeFileData = (e) => {
                        if ( e.data?.msg !== 'sendMeFileData' ) return;
                        // Reject anything that isn't our picker on the trusted GUI origin.
                        if ( e.origin !== puter.defaultGUIOrigin ) return;
                        if ( ! picker || e.source !== picker ) return;

                        // Send the file data to the picker, targeting the trusted origin only.
                        e.source.postMessage({
                            msg: 'showSaveFilePickerPopup',
                            content: url ? undefined : content,
                            url: url ? url.toString() : undefined,
                            suggestedName: suggestedName ?? '',
                            env: this.env,
                            uuid: msg_id,
                        }, puter.defaultGUIOrigin);

                        // A popup has the data now; remove this exact listener.
                        if ( ! framed ) window.removeEventListener('message', onSendMeFileData);
                    };
                    window.addEventListener('message', onSendMeFileData);
                    return () => window.removeEventListener('message', onSendMeFileData);
                };

                this.#showWebPicker({
                    action: 'show-save-file-picker',
                    msgId: msg_id,
                    url: `${puter.defaultGUIOrigin}/action/show-save-file-picker?embedded_in_popup=true&msg_id=${msg_id}&appInstanceID=${this.appInstanceID}&env=${this.env}&blobUrl=${encodeURIComponent(objectUrl)}`,
                    title: 'Puter: Save File',
                    onWindow: sendFileDataTo,
                });
            }
            this.#registerPickerCallback(msg_id, resolve, undefinedOnCancel);
        });

        resolveOnlyPromise.undefinedOnCancel = undefinedOnCancel.promise;

        return resolveOnlyPromise;
    };

    /**
     * Sets a window title. `callback` is vestigial and never invoked.
     *
     * @param {string} title
     * @param {string | WindowHandle} [window_id] the window to target; defaults to the app's main window
     * @param {unknown} [callback] ignored
     * @returns {Promise<unknown>}
     */
    setWindowTitle (title, window_id, callback) {
        if ( typeof window_id === 'function' ) {
            callback = window_id;
            window_id = undefined;
        } else if ( typeof window_id === 'object' && window_id !== null ) {
            window_id = window_id.id;
        }

        return new Promise((resolve) => {
            this.#postMessageWithCallback('setWindowTitle', resolve, { new_title: title, window_id: window_id });
        });
    };

    /**
     * Sets a window's width. Values below 200 are clamped to 200. `callback` is vestigial and never invoked.
     *
     * @param {number} width
     * @param {string | WindowHandle} [window_id] the window to target; defaults to the app's main window
     * @param {unknown} [callback] ignored
     * @returns {Promise<unknown>}
     */
    setWindowWidth (width, window_id, callback) {
        if ( typeof window_id === 'function' ) {
            callback = window_id;
            window_id = undefined;
        } else if ( typeof window_id === 'object' && window_id !== null ) {
            window_id = window_id.id;
        }

        return new Promise((resolve) => {
            this.#postMessageWithCallback('setWindowWidth', resolve, { width: width, window_id: window_id });
        });
    };

    /**
     * Sets a window's height. Values below 200 are clamped to 200. `callback` is vestigial and never invoked.
     *
     * @param {number} height
     * @param {string | WindowHandle} [window_id] the window to target; defaults to the app's main window
     * @param {unknown} [callback] ignored
     * @returns {Promise<unknown>}
     */
    setWindowHeight (height, window_id, callback) {
        if ( typeof window_id === 'function' ) {
            callback = window_id;
            window_id = undefined;
        } else if ( typeof window_id === 'object' && window_id !== null ) {
            window_id = window_id.id;
        }

        return new Promise((resolve) => {
            this.#postMessageWithCallback('setWindowHeight', resolve, { height: height, window_id: window_id });
        });
    };

    /**
     * Sets a window's width and height. Values below 200 are clamped to 200. `callback` is vestigial and never invoked.
     *
     * @param {number} width
     * @param {number} height
     * @param {string | WindowHandle} [window_id] the window to target; defaults to the app's main window
     * @param {unknown} [callback] ignored
     * @returns {Promise<unknown>}
     */
    setWindowSize (width, height, window_id, callback) {
        if ( typeof window_id === 'function' ) {
            callback = window_id;
            window_id = undefined;
        } else if ( typeof window_id === 'object' && window_id !== null ) {
            window_id = window_id.id;
        }

        return new Promise((resolve) => {
            this.#postMessageWithCallback('setWindowSize', resolve, { width: width, height: height, window_id: window_id });
        });
    };

    /**
     * Moves a window to a position on screen. `callback` is vestigial and never invoked.
     *
     * @param {number} x
     * @param {number} y
     * @param {string | WindowHandle} [window_id] the window to target; defaults to the app's main window
     * @param {unknown} [callback] ignored
     * @returns {Promise<unknown>}
     */
    setWindowPosition (x, y, window_id, callback) {
        if ( typeof window_id === 'function' ) {
            callback = window_id;
            window_id = undefined;
        } else if ( typeof window_id === 'object' && window_id !== null ) {
            window_id = window_id.id;
        }

        return new Promise((resolve) => {
            this.#postMessageWithCallback('setWindowPosition', resolve, { x, y, window_id });
        });
    };

    /**
     * Sets a window's vertical position. `callback` is vestigial and never invoked.
     *
     * @param {number} y
     * @param {string | WindowHandle} [window_id] the window to target; defaults to the app's main window
     * @param {unknown} [callback] ignored
     * @returns {Promise<unknown>}
     */
    setWindowY (y, window_id, callback) {
        if ( typeof window_id === 'function' ) {
            callback = window_id;
            window_id = undefined;
        } else if ( typeof window_id === 'object' && window_id !== null ) {
            window_id = window_id.id;
        }

        return new Promise((resolve) => {
            this.#postMessageWithCallback('setWindowY', resolve, { y, window_id });
        });
    };

    /**
     * Sets a window's horizontal position. `callback` is vestigial and never invoked.
     *
     * @param {number} x
     * @param {string | WindowHandle} [window_id] the window to target; defaults to the app's main window
     * @param {unknown} [callback] ignored
     * @returns {Promise<unknown>}
     */
    setWindowX (x, window_id, callback) {
        if ( typeof window_id === 'function' ) {
            callback = window_id;
            window_id = undefined;
        } else if ( typeof window_id === 'object' && window_id !== null ) {
            window_id = window_id.id;
        }

        return new Promise((resolve) => {
            this.#postMessageWithCallback('setWindowX', resolve, { x, window_id });
        });
    };

    /**
     * Shows the app's window.
     *
     * @returns {void}
     */
    showWindow () {
        this.#postMessageWithObject('showWindow');
    };

    /**
     * Hides the app's window.
     *
     * @returns {void}
     */
    hideWindow () {
        this.#postMessageWithObject('hideWindow');
    };

    /**
     * Toggles the app's window between shown and hidden.
     *
     * @returns {void}
     */
    toggleWindow () {
        this.#postMessageWithObject('toggleWindow');
    };

    /**
     * Installs a menubar along the top of the window.
     *
     * @param {MenubarOptions} spec
     * @returns {void}
     */
    setMenubar (spec) {
        if ( this.messageTarget ) {
            this.#postMessageWithObject('setMenubar', spec);
            return;
        }
        // Standalone fallback: render web component
        // Replace any existing menubar
        document.querySelectorAll('puter-menubar').forEach(el => el.remove());
        const el = document.createElement('puter-menubar');
        // Forward an explicit theme ('dark' | 'light') to the web component;
        // unset → the component follows the system preference. The component
        // also forwards this to the dropdowns it spawns. (env=web only.)
        if ( spec.theme ) el.setAttribute('theme', spec.theme);
        el.items = spec.items || [];
        document.body.appendChild(el);
    };

    /**
     * Whether every permission in a request is already held, read without
     * prompting and without changing anything.
     *
     * A check that couldn't be made is not an answer: no token, an unreadable
     * request, a failed read, or one that outlasts its timeout all fall through
     * to the prompt.
     *
     * @param {{ permission?: string, permissions?: string[] }} options
     * @returns {Promise<boolean>}
     */
    async #alreadyHeld (options) {
        if ( ! this.authToken ) return false;
        const requested = Array.isArray(options?.permissions)
            ? options.permissions
            : [options?.permission];
        // The prompt paths answer false for a shape they can't read themselves.
        if ( requested.length === 0
            || requested.length > MAX_REQUESTED_PERMISSIONS
            || requested.some(p => typeof p !== 'string' || p === '') ) {
            return false;
        }
        // A desktop that says so answers push itself: it tells a website's own grant apart.
        if ( this.desktopAnswersPush_() && requested.includes(PUSH_NOTIFICATIONS_PERMISSION) ) return false;
        // Only the prompt knows which team the user will pick.
        if ( requested.includes(TEAM_MEMBERS_PICK_PERMISSION) ) return false;
        let expiry;
        try {
            const held = await Promise.race([
                checkPermissions(this.puter, [...new Set(requested)]),
                // Waiting out a stalled read would cost the popup its gesture.
                new Promise((resolve) => {
                    expiry = setTimeout(() => resolve(null), PERMISSION_CHECK_TIMEOUT_MS);
                }),
            ]);
            if ( held === null ) return false;
            // Every scope: one prompt is one decision, so partly-held is unheld.
            return requested.every(p => held[p] === true);
        } catch (e) {
            return false;
        } finally {
            clearTimeout(expiry);
        }
    }

    /**
     * Asks the user to grant a permission to this app. Inside the Puter GUI
     * the request is relayed to the desktop; on the web the permission
     * dialog is shown in a popup window on the Puter origin.
     *
     * One prompt may cover several scopes: pass `permissions` instead of
     * `permission` and the user answers for the whole list at once.
     *
     * Access already granted resolves `true` without prompting. The exception
     * is `notifications:push` inside a Puter desktop that answers push requests
     * itself: there, a grant held only from the app's own website is asked for.
     *
     * @param {{ permission?: string, permissions?: string[], create?: boolean | 'dir' | 'file' }} options
     *   `create`: for an `fs:` permission naming a path that doesn't exist,
     *   create it server-side after the user approves. Defaults to `true`;
     *   `false` opts out, `'dir'`/`'file'` force the kind. See `puter.perms.request`.
     * @returns {Promise<boolean>} `true` only if the permission was granted.
     * @throws {{ message: string, code: 'invalid_argument' }} if `create` is
     *   set to anything but `true`, `false`, `'dir'`, or `'file'`.
     * @deprecated Use `puter.perms.request()` with a resource, such as
     *   `puter.perms.request('fs', { path, access })`.
     */
    async requestPermission (options) {
        return (await this.requestPermissionGrant_(options)) !== null;
    }

    /**
     * Backs `requestPermission` and `puter.perms.request()`: the permissions
     * granted, with the team the user picked in place of the pick placeholder,
     * or null when denied.
     * @internal
     * @param {{ permission?: string, permissions?: string[], create?: boolean | 'dir' | 'file' }} options
     * @returns {Promise<string[] | null>}
     */
    async requestPermissionGrant_ (options) {
        const create = options?.create;
        if ( create !== undefined
            && create !== true && create !== false
            && create !== 'dir' && create !== 'file' ) {
            throw new PuterJSError('create must be true, false, "dir", or "file"', 'invalid_argument');
        }

        // Only where a prompt would be raised. Elsewhere this answers false
        // without asking anyone, and a check must not turn that into a grant.
        const requested = Array.isArray(options?.permissions)
            ? options.permissions
            : [options?.permission];
        // A desktop that picked for the user says what it granted; an older
        // one granted exactly what was asked.
        const grantedList = (granted) =>
            Array.isArray(granted)
            && granted.length > 0
            && granted.every(p => typeof p === 'string' && p !== '')
                ? granted
                : requested;

        if ( ( this.env === 'app' || this.env === 'web' )
            && await this.#alreadyHeld(options) ) {
            return requested;
        }

        if ( this.env === 'app' ) {
            const result = await this.#postMessageAsync('requestPermission', { options });
            return result.granted === true ? grantedList(result.permissions) : null;
        }

        // The popup flow is for third-party websites only. In every other
        // environment it either can't work (workers and node have no window
        // to open a popup from) or makes no sense — inside the Puter GUI
        // itself ('gui') the popup would prompt the user to grant this
        // permission to Puter's own origin. Those callers keep the previous
        // behavior of resolving false.
        if ( this.env !== 'web' ) {
            return null;
        }
        if ( ! globalThis.open || ! globalThis.document ) {
            return null;
        }
        // The popup carries the request in its URL, so cap the list: a link is
        // attacker-supplied, and an unbounded one could stack an unreadable
        // consent prompt in front of the user (and overflow the URL).
        if (
            requested.length === 0 ||
            requested.length > MAX_REQUESTED_PERMISSIONS ||
            requested.some(p => typeof p !== 'string' || p === '')
        ) {
            return null;
        }

        // How long to wait, after the popup is observed closed, for a
        // decision message that may still be in flight.
        const CLOSE_GRACE_MS = 1000;

        // The popup's messages arrive tagged with the browser's canonical
        // serialization of its origin, while `defaultGUIOrigin` is
        // configuration-supplied text — a trailing slash, an explicit default
        // port, or a stray path would fail a raw comparison. A dropped message
        // here doesn't just hang: an unseen `permissionPromptReady` makes the
        // popup's close read as a severed opener, and an unseen decision then
        // reports a permission the user granted as denied. Parse once and
        // compare canonical-to-canonical. A configured origin that can't parse
        // can't host the prompt at all, so deny up front.
        let gui_origin;
        try {
            gui_origin = new URL(puter.defaultGUIOrigin).origin;
        } catch (e) {
            return null;
        }

        return new Promise((resolve) => {
            // Unique per request, and not reused across page loads. The counter
            // alone is a small integer that restarts at 1 on every load, and there
            // is a window — the whole time the no-gesture consent dialog waits for
            // its Continue click — where no popup exists yet, so `event.source` is
            // not pinned and any window on the GUI origin is accepted. A permission
            // popup left open from before a reload posts exactly this message shape
            // to its opener on the way out, and its counter value would collide
            // with a fresh request's, settling it with a decision the user made
            // about a different permission. The random suffix is what makes the
            // two impossible to confuse. The GUI echoes the value back verbatim as
            // a string, which the loose `!=` below compares correctly.
            const msg_id = `${this.#messageID++}-${Math.random().toString(36).slice(2, 10)}`;
            // Repeated `permission=` params rather than a JSON blob, so the GUI
            // reads a list of plain strings with no parsing step to get wrong.
            const query = requested
                .map(p => `permission=${encodeURIComponent(p)}`)
                .join('&');
            // Left out when absent so the GUI applies its default; an explicit
            // `false` has to travel, or the popup would create anyway.
            const create_param = create === undefined ? '' : `&create=${encodeURIComponent(String(create))}`;
            const url = `${gui_origin}/action/request-permission?embedded_in_popup=true&msg_id=${encodeURIComponent(msg_id)}&${query}${create_param}`;

            // Guards against settling more than once across the message,
            // popup-closed, and dialog-cancel code paths.
            let settled = false;
            // Interval id for polling whether the user closed the popup.
            let checkClosed = null;
            // The popup we opened; pinned as the expected `event.source`.
            let popupWindow = null;
            // The consent dialog, when the no-gesture path had to create one.
            let consentDialog = null;
            // Set when the popup announces itself, which it can only do while
            // the opener relationship is intact. See the `closed` handler.
            let promptReady = false;

            const cleanup = () => {
                if ( checkClosed ) {
                    clearInterval(checkClosed);
                    checkClosed = null;
                }
                window.removeEventListener('message', messageHandler);
                // Once answered the dialog is inert; leaving it appended would
                // stack one dead element per request for the page's lifetime.
                consentDialog?.remove();
                consentDialog = null;
            };

            const settle = (granted, permissions) => {
                if ( settled ) return;
                settled = true;
                cleanup();
                resolve(granted ? grantedList(permissions) : null);
            };

            const messageHandler = (e) => {
                // Only accept the decision from the Puter GUI origin AND from
                // the popup we opened. Origin alone is insufficient (any frame
                // on the GUI domain could post), so also pin event.source.
                // msg_id binds the message to this request.
                if ( e.origin !== gui_origin ) return;
                if ( popupWindow && e.source !== popupWindow ) return;
                if ( e.data?.original_msg_id != msg_id ) return;
                // The popup reporting that it is up and can reach us. Carries
                // no decision — it only tells the `closed` handler below which
                // kind of window it is looking at.
                if ( e.data?.msg === 'permissionPromptReady' ) {
                    promptReady = true;
                    return;
                }
                if ( e.data?.msg !== 'permissionGranted' ) return;
                settle(e.data.granted === true, e.data.permissions);
            };
            window.addEventListener('message', messageHandler);

            // Once the popup exists, watch for the user closing it without
            // answering. `popup` is null if the browser blocked it.
            const watchPopup = (popup) => {
                if ( settled ) return;
                if ( ! popup ) {
                    settle(false);
                    return;
                }
                // Pin the expected event.source before anything can return
                // early: until this is set the message handler accepts a
                // decision from any window on the GUI origin, and the wait for
                // the consent dialog's Continue click is user-paced.
                popupWindow = popup;
                // A severed opener relationship means the popup can't
                // postMessage back and `popup.closed` tells us nothing about
                // the window the user is looking at — it reads `true` for a
                // detached proxy. Poll the permission check instead (mirrors
                // signIn's /login/wait fallback), giving up after a timeout.
                // `crossOriginIsolated` alone misses this: COOP severs the
                // relationship on its own, while being isolated also requires
                // COEP.
                if ( window.crossOriginIsolated || popup.closed ) {
                    pollDecision();
                    return;
                }
                // `closed` read right after `window.open()` cannot see COOP
                // severing yet: the popup is still the initial about:blank in
                // this browsing-context group, and the group is only swapped
                // when the navigation to the Puter origin *commits*. So
                // severing shows up here, in the poll, as `closed` flipping
                // true — indistinguishable, by itself, from the user closing
                // the window.
                //
                // The two are told apart by whether the popup ever announced
                // itself: that message can only arrive while the opener
                // relationship is intact, so having seen it proves a close is a
                // real close and the answer is now. Never having seen it means
                // the channel may be severed, with the prompt live in a window
                // that cannot answer — reporting a denial there would tell the
                // site "denied" while the user goes on to click Allow and commit
                // the grant, so the decision is read back from the server
                // instead. Elapsed time cannot stand in for this: a slow popup
                // navigation commits the severing whenever it commits.
                checkClosed = setInterval(() => {
                    if ( ! popup.closed ) return;
                    clearInterval(checkClosed);
                    checkClosed = null;
                    const severed = ! promptReady;
                    // The GUI posts the decision and then closes the popup,
                    // and cross-process postMessage delivery is not ordered
                    // relative to `closed` becoming true. Give an in-flight
                    // decision message its grace period before acting on the
                    // close — on either branch, since a real answer already on
                    // its way outranks whatever the close is taken to mean.
                    setTimeout(() => {
                        if ( settled ) return;
                        if ( severed ) {
                            // The decision can still be read back from the
                            // server. A denial can't (nothing is written for
                            // it), so this only ends early on a grant —
                            // otherwise it waits out the poll timeout before
                            // answering false.
                            pollDecision();
                            return;
                        }
                        settle(false);
                    }, CLOSE_GRACE_MS);
                }, 100);
            };

            const pollDecision = async () => {
                const POLL_INTERVAL_MS = 2000;
                const POLL_TIMEOUT_MS = 5 * 60 * 1000;
                // Per-attempt budget, generous enough that a slow-but-working
                // connection still gets an answer, short enough that the deadline
                // below stays meaningful.
                const POLL_REQUEST_TIMEOUT_MS = 10000;
                // The check needs this site's own token, and a permission popup
                // deliberately never hands one over. Without it every iteration
                // would skip the request and the loop would just burn its whole
                // timeout before answering — so answer now.
                if ( ! puter.authToken ) {
                    settle(false);
                    return;
                }
                // The server can't say which team was picked.
                if ( requested.includes(TEAM_MEMBERS_PICK_PERMISSION) ) {
                    settle(false);
                    return;
                }
                const started = Date.now();
                while ( ! settled && Date.now() - started < POLL_TIMEOUT_MS ) {
                    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
                    if ( settled ) return;
                    if ( ! puter.authToken ) continue;
                    // Time-box each attempt. The loop only re-reads the clock
                    // between iterations, so a request that never settles — a
                    // stalled connection, a proxy that accepts and never replies
                    // — parks this `await` forever: POLL_TIMEOUT_MS is never
                    // reached, `settle` is never called, and the caller's promise
                    // stays pending for the life of the page with the listener
                    // still attached. The popup is already closed on this branch,
                    // so nothing the user does can recover it.
                    const controller = typeof AbortController !== 'undefined'
                        ? new AbortController()
                        : null;
                    const attempt_timer = setTimeout(
                        () => controller?.abort(),
                        POLL_REQUEST_TIMEOUT_MS,
                    );
                    try {
                        const resp = await fetch(`${puter.APIOrigin}/auth/check-permissions`, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'Authorization': `Bearer ${puter.authToken}`,
                            },
                            body: JSON.stringify({ permissions: requested }),
                            ...(controller ? { signal: controller.signal } : {}),
                        });
                        if ( ! resp.ok ) continue;
                        const data = await resp.json();
                        // The whole list, since one prompt is one decision.
                        if ( requested.every(p => data?.permissions?.[p] === true) ) {
                            settle(true);
                        }
                    } catch (e) {
                        // Transient network failure, or this attempt's abort; keep
                        // polling until the deadline above is reached.
                    } finally {
                        // Runs on the `continue` paths too.
                        clearTimeout(attempt_timer);
                    }
                }
                settle(false);
            };

            // Every path out of here resolves a boolean, so anything that
            // throws while launching — `window.open` refused outright by a
            // policy or an override rather than returning null, a dialog that
            // won't construct, no `document.body` yet because this was called
            // from a <head> script — has to deny rather than reject.
            try {
                // Opens the popup now under a user gesture, else from the
                // dialog's Continue click. Unique window name per request:
                // window.open() reuses a window with the same name, which
                // would hijack a popup an earlier, still-pending request is
                // waiting on.
                consentDialog = PuterDialog.launch({
                    popupURL: url,
                    popupName: `puter-permission-${msg_id}`,
                    onLaunch: (popup) => watchPopup(popup),
                    onCancel: () => settle(false),
                });
            } catch (e) {
                // `settle` runs cleanup, so the message listener is dropped too.
                settle(false);
            }
        });
    };

    /**
     * Opens a dialog the user can use to send feedback to this app's
     * developer. The message is delivered by Puter (stored and emailed to the
     * developer); it never passes through the app. Requires the developer to
     * have opted in by setting `feedbackEnabled` on the app — otherwise the
     * dialog tells the user feedback is unavailable.
     *
     * In the `app` environment the Puter desktop renders the dialog. In the
     * `web` environment a first-party page one label under the Puter origin
     * shows it in a frame over the page when the user's Puter session is the
     * one the page is signed in as; otherwise a puter.com popup hosts it
     * (signing the user in first if needed). Every other environment
     * resolves `false`.
     *
     * @returns {Promise<boolean>} `true` when the user submitted feedback,
     *   `false` when the dialog was dismissed or feedback is unavailable.
     *   Never rejects. On a cross-origin-isolated page COOP severs the
     *   popup's link to the opener, so the promise resolves `false` while
     *   the popup stays open and the user may still submit — `false` means
     *   "not confirmed", not "not sent".
     */
    async showFeedbackDialog () {
        if ( this.env === 'app' ) {
            if ( ! this.#guiOffers('feedback-dialog') ) {
                return false;
            }
            const result = await this.#postMessageAsync('showFeedbackDialog', {});
            return result?.sent === true;
        }

        // The popup flow is for third-party websites only. In every other
        // environment it either can't work (workers and node have no window
        // to open a popup from) or makes no sense. Those callers resolve
        // false rather than reject — dialogs are resolve-only.
        if ( this.env !== 'web' ) {
            return false;
        }
        const embedded = await this.#showFeedbackEmbed();
        if ( embedded ) {
            return embedded.sent;
        }
        // The app's identity is deliberately NOT in the popup URL: the GUI
        // derives it from the browser-attested opener origin, so a link
        // can't open a feedback dialog in another app's name.
        const result = await this.#runGuiActionPopup({
            action: 'send-feedback',
            replyMsg: 'feedbackDialogClosed',
            popupName: 'puter-feedback',
        });
        return result?.sent === true;
    };

    /**
     * The framed feedback dialog for a first-party page that is signed in, or
     * null when the popup has to host it. One at a time: a call while one is
     * open resolves `{ sent: false }`, as the desktop does.
     *
     * @returns {Promise<{ sent: boolean } | null>}
     */
    async #showFeedbackEmbed () {
        if ( ! globalThis.document?.body ) return null;
        if ( ! canFrameGuiEmbed(globalThis.location?.href, puter.defaultGUIOrigin) ) return null;
        if ( ! puter.auth?.isSignedIn?.() ) return null;
        if ( this.#feedbackEmbedOpen ) return { sent: false };
        this.#feedbackEmbedOpen = true;
        try {
            const user = await this.#frameUser();
            if ( ! user ) return null;
            return await showFeedbackEmbed({ guiOrigin: puter.defaultGUIOrigin, userUuid: user.uuid });
        } finally {
            this.#feedbackEmbedOpen = false;
        }
    }

    /**
     * Opens `/action/<action>` on the GUI origin in a popup and waits for
     * its single result message. Resolves the message's data, or `null` when
     * the popup is blocked, dismissed, or cut off from this page (COOP).
     * Never rejects.
     *
     * @param {Object} opts
     * @param {string} opts.action Popup action the GUI handles.
     * @param {Record<string, string>} [opts.params] Extra query parameters.
     * @param {string} opts.replyMsg `msg` of the result the GUI posts back.
     * @param {string} opts.popupName Prefix for the popup's window name.
     * @returns {Promise<Record<string, unknown> | null>}
     */
    async #runGuiActionPopup ({ action, params = {}, replyMsg, popupName }) {
        if ( ! globalThis.open || ! globalThis.document ) {
            return null;
        }

        // See requestPermission: canonical-to-canonical origin comparison. A
        // configured origin that can't parse can't host the dialog at all.
        let gui_origin;
        try {
            gui_origin = new URL(puter.defaultGUIOrigin).origin;
        } catch (e) {
            return null;
        }

        // How long to wait, after the popup is observed closed, for a result
        // message that may still be in flight.
        const CLOSE_GRACE_MS = 1000;

        return new Promise((resolve) => {
            // Unique per request and not reused across page loads — same
            // stale-popup collision reasoning as requestPermission.
            const msg_id = `${this.#messageID++}-${Math.random().toString(36).slice(2, 10)}`;
            const query = new URLSearchParams({ embedded_in_popup: 'true', msg_id, ...params });
            const url = `${gui_origin}/action/${action}?${query}`;
            const name = `${popupName}-${msg_id}`;

            // Guards against settling more than once across the message,
            // popup-closed, and dialog-cancel code paths.
            let settled = false;
            let checkClosed = null;
            let popupWindow = null;
            let consentDialog = null;

            const cleanup = () => {
                if ( checkClosed ) {
                    clearInterval(checkClosed);
                    checkClosed = null;
                }
                window.removeEventListener('message', messageHandler);
                consentDialog?.remove();
                consentDialog = null;
            };

            const settle = (data) => {
                if ( settled ) return;
                settled = true;
                cleanup();
                resolve(data ?? null);
            };

            const messageHandler = (e) => {
                // Only accept the result from the Puter GUI origin AND from
                // the popup we opened; msg_id binds it to this request. The
                // GUI echoes msg_id back as a string, which the loose `!=`
                // compares correctly.
                if ( e.origin !== gui_origin ) return;
                if ( popupWindow && e.source !== popupWindow ) return;
                if ( e.data?.original_msg_id != msg_id ) return;
                if ( e.data?.msg !== replyMsg ) return;
                settle(e.data);
            };
            window.addEventListener('message', messageHandler);

            const watchPopup = (popup) => {
                if ( settled ) return;
                if ( ! popup ) {
                    settle(null);
                    return;
                }
                // Pin the expected event.source before anything can return
                // early.
                popupWindow = popup;
                // A severed opener relationship (COOP) means the popup can't
                // post the result back and `popup.closed` tells us nothing,
                // so the outcome is unknowable here: report null now rather
                // than hang. The popup stays open for the user.
                if ( window.crossOriginIsolated || popup.closed ) {
                    settle(null);
                    return;
                }
                checkClosed = setInterval(() => {
                    if ( ! popup.closed ) return;
                    clearInterval(checkClosed);
                    checkClosed = null;
                    // The GUI posts the result and then closes the popup, and
                    // cross-process postMessage delivery is not ordered
                    // relative to `closed` becoming true — give an in-flight
                    // result its grace period before treating the close as a
                    // dismissal.
                    setTimeout(() => settle(null), CLOSE_GRACE_MS);
                }, 100);
            };

            // Every path out of here resolves, so anything that throws while
            // launching has to resolve null rather than reject.
            try {
                // Same launch as requestPermission: popup now, or from the
                // dialog's Continue click, under a per-request window name.
                consentDialog = PuterDialog.launch({
                    popupURL: url,
                    popupName: name,
                    onLaunch: (popup) => watchPopup(popup),
                    onCancel: () => settle(null),
                });
            } catch (e) {
                settle(null);
            }
        });
    }

    /**
     * Backs `puter.hosting.attach()`: lets the user pick or add a custom
     * domain for `subdomain` in a Puter dialog. The app learns only the
     * domain the user chose.
     *
     * @internal
     * @param {string} subdomain
     * @returns {Promise<import('./hosting/types.js').CustomDomain | null>}
     */
    async attachCustomDomain_ (subdomain) {
        const result = await this.#customDomainDialog(CUSTOM_DOMAIN_DIALOGS.attach, subdomain);
        return /** @type {import('./hosting/types.js').CustomDomain | null} */ (result?.domain ?? null);
    }

    /**
     * Backs `puter.hosting.detach()`: lets the user remove the custom domains
     * of `subdomain` in a Puter dialog. The app learns which ones were removed.
     *
     * @internal
     * @param {string} subdomain
     * @returns {Promise<import('./hosting/types.js').CustomDomain[]>}
     */
    async detachCustomDomain_ (subdomain) {
        const result = await this.#customDomainDialog(CUSTOM_DOMAIN_DIALOGS.detach, subdomain);
        const domains = result?.domains;
        return /** @type {import('./hosting/types.js').CustomDomain[]} */ (Array.isArray(domains) ? domains : []);
    }

    /**
     * Shows a custom domain dialog wherever this page can: the desktop's, a
     * frame over the page, or a popup. Resolves the GUI's reply, or null.
     *
     * @param {CustomDomainDialog} dialog
     * @param {string} subdomain
     * @returns {Promise<Record<string, unknown> | null>}
     */
    async #customDomainDialog (dialog, subdomain) {
        if ( this.env === 'app' ) {
            // An older desktop has no handler and would never reply; see
            // showFeedbackDialog.
            if ( ! this.#guiOffers(dialog.feature) ) {
                throw new PuterJSError(dialog.unsupported, 'not_supported');
            }
            return await this.#postMessageAsync(dialog.ipcMsg, { subdomain });
        }

        if ( this.env !== 'web' ) {
            throw new PuterJSError(
                `puter.hosting.${dialog.method}() needs a browser page or a Puter app`,
                'not_available',
            );
        }
        // Not awaited where no frame can show, so the popup opens within the click.
        if ( this.#canFrameForUser() ) {
            const framed = await this.#showCustomDomainFrame(dialog, subdomain);
            if ( framed ) return framed;
        }
        return await this.#runGuiActionPopup({
            action: dialog.action,
            params: { subdomain },
            replyMsg: dialog.replyMsg,
            popupName: 'puter-custom-domain',
        });
    }

    /**
     * The custom domain dialog in a frame over the page, for the page's
     * signed-in user, or null when the popup has to host it. One at a time: a
     * call while one is open resolves as if it was closed, as the desktop does.
     *
     * @param {CustomDomainDialog} dialog
     * @param {string} subdomain
     * @returns {Promise<Record<string, unknown> | null>}
     */
    async #showCustomDomainFrame (dialog, subdomain) {
        if ( this.#customDomainFrameOpen ) return {};
        this.#customDomainFrameOpen = true;
        try {
            const user = await this.#frameUser();
            if ( ! user ) return null;
            const msgId = `${this.#messageID++}-${Math.random().toString(36).slice(2, 10)}`;
            return await showPopupFrame({
                guiOrigin: puter.defaultGUIOrigin,
                action: dialog.action,
                fragment: { user: user.uuid, subdomain, msg_id: msgId },
                title: dialog.title,
                closed: () => ({}),
                onMessage: (data, finish) => {
                    if ( data.msg !== dialog.replyMsg || data.original_msg_id !== msgId ) return;
                    finish(data);
                },
            });
        } finally {
            this.#customDomainFrameOpen = false;
        }
    }

    /** Whether the host GUI lists this feature in `puter.gui_features` on the app iframe's URL (see appLaunchUrl.js); a GUI without a dialog's handler never replies, and a real reply waits for the user, so no timeout can stand in for this. @param {string} feature @returns {boolean} */
    #guiOffers (feature) {
        return this.#guiFeatures.includes(feature);
    }

    /** Whether the host desktop settles a held `notifications:push` itself; one that doesn't say so would prompt for it. @internal @returns {boolean} */
    desktopAnswersPush_ () {
        return this.env === 'app' && this.#guiOffers('push-permission');
    }

    /** Backs `puter.notifications.status()` inside the desktop: this browser's push state for this app, or null from a desktop that can't answer. @internal @returns {Promise<string | null>} */
    async pushStatus_ () {
        if ( this.env !== 'app' || ! this.#guiOffers('push-status') ) return null;
        const result = await this.#ipc_stub({ method: 'pushStatus', parameters: {} });
        return typeof result?.state === 'string' ? result.state : null;
    }

    /** Backs `puter.notifications.disable()` inside the desktop: revokes this app's `notifications:push` grant. @internal @returns {Promise<boolean>} Whether the app held it; `false` from a desktop that can't */
    async disablePush_ () {
        if ( this.env !== 'app' || ! this.#guiOffers('disable-push') ) return false;
        let result;
        try {
            result = await this.#ipc_stub({ method: 'disablePush', parameters: {} });
        } catch ( e ) {
            throw PuterJSError.from(e);
        }
        return result?.removed === true;
    }

    /** Offers to turn push on in the user's browser, for `puter.notifications.enablePush()`: the desktop shows the offer in the `app` environment, a popup on the Puter origin does in `web` (call it from a click), and every other environment resolves `false`. @internal @returns {Promise<boolean>} `true` when this browser now receives pushes */
    async enablePush () {
        if ( this.env === 'app' ) {
            if ( ! this.#guiOffers('enable-push') ) {
                return false;
            }
            const result = await this.#postMessageAsync('enablePush', {});
            return result?.state === 'on';
        }

        if ( this.env !== 'web' ) {
            return false;
        }
        if ( ! globalThis.open || ! globalThis.document ) {
            return false;
        }

        // See requestPermission: canonical-to-canonical origin comparison.
        let gui_origin;
        try {
            gui_origin = new URL(puter.defaultGUIOrigin).origin;
        } catch (e) {
            return false;
        }

        // How long a result message may still arrive after the popup is observed closed.
        const CLOSE_GRACE_MS = 1000;

        return new Promise((resolve) => {
            // Unique per request and per page load, as in requestPermission; the GUI knows the site by its attested opener origin.
            const msg_id = `${this.#messageID++}-${Math.random().toString(36).slice(2, 10)}`;
            const url = `${gui_origin}/action/enable-push?embedded_in_popup=true&msg_id=${encodeURIComponent(msg_id)}`;

            let settled = false;
            let checkClosed = null;
            let popupWindow = null;
            let consentDialog = null;

            const cleanup = () => {
                if ( checkClosed ) {
                    clearInterval(checkClosed);
                    checkClosed = null;
                }
                window.removeEventListener('message', messageHandler);
                consentDialog?.remove();
                consentDialog = null;
            };

            const settle = (enabled) => {
                if ( settled ) return;
                settled = true;
                cleanup();
                resolve(enabled === true);
            };

            const messageHandler = (e) => {
                // The GUI origin, the popup opened here, and this request; msg_id comes back as a string, so `!=`.
                if ( e.origin !== gui_origin ) return;
                if ( popupWindow && e.source !== popupWindow ) return;
                if ( e.data?.original_msg_id != msg_id ) return;
                if ( e.data?.msg !== 'pushEnabled' ) return;
                settle(e.data.state === 'on');
            };
            window.addEventListener('message', messageHandler);

            const watchPopup = (popup) => {
                if ( settled ) return;
                if ( ! popup ) {
                    settle(false);
                    return;
                }
                popupWindow = popup;
                // With the opener relationship severed (COOP) the popup cannot post back; it stays open and the outcome is not confirmed.
                if ( window.crossOriginIsolated || popup.closed ) {
                    settle(false);
                    return;
                }
                checkClosed = setInterval(() => {
                    if ( ! popup.closed ) return;
                    clearInterval(checkClosed);
                    checkClosed = null;
                    // The result is posted before the close and may still be in flight.
                    setTimeout(() => settle(false), CLOSE_GRACE_MS);
                }, 100);
            };

            // Anything that throws while launching resolves false rather than rejecting.
            try {
                // Popup now under a user gesture, else from the dialog's Continue click.
                consentDialog = PuterDialog.launch({
                    popupURL: url,
                    popupName: `puter-push-${msg_id}`,
                    message: 'This website wants to send you push notifications through Puter.',
                    onLaunch: (popup) => watchPopup(popup),
                    onCancel: () => settle(false),
                });
            } catch (e) {
                settle(false);
            }
        });
    };

    /**
     * Greys out a menubar item so it cannot be clicked.
     *
     * @param {string} item_id
     * @returns {void}
     */
    disableMenuItem (item_id) {
        this.#postMessageWithObject('disableMenuItem', { id: item_id });
    };

    /**
     * Re-enables a menubar item disabled with `disableMenuItem`.
     *
     * @param {string} item_id
     * @returns {void}
     */
    enableMenuItem (item_id) {
        this.#postMessageWithObject('enableMenuItem', { id: item_id });
    };

    /**
     * Sets a menubar item's icon. Must be a `data:image` URI.
     *
     * @param {string} item_id
     * @param {string} icon
     * @returns {void}
     */
    setMenuItemIcon (item_id, icon) {
        this.#postMessageWithObject('setMenuItemIcon', { id: item_id, icon: icon });
    };

    /**
     * Sets the icon a menubar item shows while hovered or active. Must be a
     * `data:image` URI.
     *
     * @param {string} item_id
     * @param {string} icon
     * @returns {void}
     */
    setMenuItemIconActive (item_id, icon) {
        this.#postMessageWithObject('setMenuItemIconActive', { id: item_id, icon: icon });
    };

    /**
     * Shows or clears the check mark on a menubar item.
     *
     * @param {string} item_id
     * @param {boolean} checked
     * @returns {void}
     */
    setMenuItemChecked (item_id, checked) {
        this.#postMessageWithObject('setMenuItemChecked', { id: item_id, checked: checked });
    };

    /**
     * Opens a context menu at the pointer. Item actions run on click.
     *
     * @param {ContextMenuOptions} spec
     * @returns {void}
     */
    contextMenu (spec) {
        if ( this.messageTarget ) {
            this.#postMessageWithObject('contextMenu', spec);
            return;
        }
        // Standalone fallback: render web component
        const el = document.createElement('puter-context-menu');
        // Forward an explicit theme ('dark' | 'light') to the web component;
        // unset → the component follows the system preference. The component
        // also forwards this to any submenus it spawns. (env=web only.)
        if ( spec.theme ) el.setAttribute('theme', spec.theme);
        el.items = spec.items || [];
        // Use mouse position or provided position
        const x = spec.x ?? (globalThis.event?.clientX ?? 0);
        const y = spec.y ?? (globalThis.event?.clientY ?? 0);
        el.setAttribute('x', String(x));
        el.setAttribute('y', String(y));
        document.body.appendChild(el);
    };

    /**
     * Asynchronously extracts entries from DataTransferItems, like files and directories.
     *
     * @param {DataTransferItemList} dataTransferItems - List of data transfer items from a drag-and-drop operation.
     * @param {Object} [options={}] - Optional settings.
     * @param {boolean} [options.raw=false] - Determines if the file path should be processed.
     * @returns {Promise<Array<File|FileSystemEntry>>} - A promise that resolves to an array of File or FileSystemEntry objects.
     * @throws {Error} - Throws an error if there's an EncodingError and provides information about how to solve it.
     *
     * @example
     * const items = event.dataTransfer.items;
     * const entries = await getEntriesFromDataTransferItems(items, { raw: false });
     */
    getEntriesFromDataTransferItems = async function (dataTransferItems, options = { raw: false }) {
        const checkErr = (err) => {
            if ( this.getEntriesFromDataTransferItems.didShowInfo ) return;
            if ( err.name !== 'EncodingError' ) return;
            this.getEntriesFromDataTransferItems.didShowInfo = true;
            const infoMsg = `${err.name} occurred within datatransfer-files-promise module\n`
                + `Error message: "${err.message}"\n`
                + 'Try serving html over http if currently you are running it from the filesystem.';
            console.warn(infoMsg);
        };

        const readFile = (entry, path = '') => {
            return new Promise((resolve, reject) => {
                entry.file(file => {
                    if ( ! options.raw ) file.filepath = path + file.name; // save full path
                    resolve(file);
                }, (err) => {
                    checkErr(err);
                    reject(err);
                });
            });
        };

        const dirReadEntries = (dirReader, path) => {
            return new Promise((resolve, reject) => {
                dirReader.readEntries(async entries => {
                    let files = [];
                    for ( let entry of entries ) {
                        const itemFiles = await getFilesFromEntry(entry, path);
                        files = files.concat(itemFiles);
                    }
                    resolve(files);
                }, (err) => {
                    checkErr(err);
                    reject(err);
                });
            });
        };

        const readDir = async (entry, path) => {
            const dirReader = entry.createReader();
            const newPath = `${path + entry.name}/`;
            let files = [];
            let newFiles;
            do {
                newFiles = await dirReadEntries(dirReader, newPath);
                files = files.concat(newFiles);
            } while ( newFiles.length > 0 );
            return files;
        };

        const getFilesFromEntry = async (entry, path = '') => {
            if ( entry === null )
            {
                return;
            }
            else if ( entry.isFile ) {
                const file = await readFile(entry, path);
                return [file];
            }
            else if ( entry.isDirectory ) {
                const files = await readDir(entry, path);
                files.push(entry);
                return files;
            }
        };

        let files = [];
        let entries = [];

        // Pull out all entries before reading them
        for ( let i = 0, ii = dataTransferItems.length; i < ii; i++ ) {
            entries.push(dataTransferItems[i].webkitGetAsEntry());
        }

        // Recursively read through all entries
        for ( let entry of entries ) {
            const newFiles = await getFilesFromEntry(entry);
            files = files.concat(newFiles);
        }

        return files;
    };

    /**
     * Asks the user to authenticate with their Puter account. Resolves once
     * they have; rejects if they cancel. Most APIs call this for you.
     *
     * @returns {Promise<void>}
     */
    authenticateWithPuter () {
        if ( this.env !== 'web' ) {
            return Promise.resolve();
        }

        // The GUI that opened this tab may be about to hand over a token.
        if ( puter.openerLaunch_ ) {
            return puter.openerLaunch_.then(() => this.authenticateWithPuter());
        }

        // if authToken is already present, resolve immediately
        if ( this.authToken ) {
            return new Promise((resolve) => {
                resolve();
            });
        }

        // If a prompt is already open, queue behind it rather than taking the
        // one slot a concurrent caller might already be waiting on.
        if ( puter.puterAuthState.isPromptOpen ) {
            return new Promise((resolve, reject) => {
                puter.puterAuthState.resolvers.push({ resolve, reject });
            });
        }

        // Show the permission prompt and set the state.
        puter.puterAuthState.isPromptOpen = true;
        puter.puterAuthState.authGranted = null;

        // Hand off to `signIn()` rather than opening a second sign-in popup of
        // our own. It is the same flow with the parts this one never grew:
        // it opens the popup directly when a user gesture is available (and
        // falls back to the consent dialog to obtain one when not), notices the
        // user closing the popup, and — on a cross-origin-isolated page, where
        // COOP severs `window.opener` so no `puter.token` message can ever come
        // back — collects the token from the `/login/set` → `/login/wait` relay
        // instead. Without that last part implicit auth could not complete at
        // all on an isolated page: every `puter.ai.chat()` / `puter.fs.*` call
        // opened a popup that had no way to return anything, while an explicit
        // `puter.auth.signIn()` worked.
        //
        // `signIn` adopts the token itself, so all that is left here is
        // settling the shared prompt state and anything queued behind it.
        const settle = (granted) => {
            puter.puterAuthState.authGranted = granted;
            puter.puterAuthState.isPromptOpen = false;
            const resolvers = puter.puterAuthState.resolvers;
            puter.puterAuthState.resolvers = [];
            for ( const resolver of resolvers ) {
                if ( granted ) {
                    resolver.resolve();
                } else {
                    resolver.reject();
                }
            }
        };

        // `request_auth` keeps the one behaviour the popup this replaced had
        // that a plain `signIn()` does not: with more than one account signed
        // in, the user gets to re-pick even if this site already holds a token
        // for them.
        return puter.auth.signIn({ request_auth: true }).then(
            () => {
                settle(true);
            },
            (err) => {
                settle(false);
                throw err;
            },
        );
    };

    /**
     * @overload
     * @param {LaunchAppOptions} options
     * @returns {Promise<AppConnection>}
     */
    /**
     * @overload
     * @param {string} [appName]
     * @param {Record<string, unknown>} [args]
     * @param {(connection: AppConnection) => void} [callback]
     * @returns {Promise<AppConnection>}
     */
    /**
     * Opens the named app in Puter with the given arguments, or takes a single
     * options object. Resolves to a connection to the launched app.
     *
     * @param {string | LaunchAppOptions} [nameOrOptions]
     * @param {Record<string, unknown>} [args]
     * @param {(connection: AppConnection) => void} [callback]
     * @returns {Promise<AppConnection>}
     */
    launchApp = async function launchApp (nameOrOptions, args, callback) {
        let pseudonym = undefined;
        let file_paths = undefined;
        let items = undefined;
        let background = undefined;
        let app_name = nameOrOptions; // becomes string after branch below

        // Handle case where app_name is an options object
        if ( typeof app_name === 'object' && app_name !== null ) {
            const options = app_name;
            app_name = options.name || options.app_name;
            file_paths = options.file_paths;
            args = args || options.args;
            callback = callback || options.callback;
            pseudonym = options.pseudonym;
            items = options.items;
            background = options.background;
        }

        if ( items ) {
            if ( ! Array.isArray(items) ) items = [];
            for ( let i = 0 ; i < items.length ; i++ ) {
                if ( items[i] instanceof FSItem ) {
                    items[i] = items[i]._internalProperties.file_signature;
                }
            }
        }

        if ( app_name && app_name.includes('#(as)') ) {
            [app_name, pseudonym] = app_name.split('#(as)');
        }

        if ( ! app_name ) app_name = puter.appName;

        const app_info = await this.#ipc_stub({
            method: 'launchApp',
            callback,
            parameters: {
                app_name,
                file_paths,
                items,
                pseudonym,
                args,
                background,
            },
        });

        return AppConnection.from(app_info, this.puter, {
            messageTarget: this.messageTarget,
            appInstanceID: this.appInstanceID,
        });
    };

    connectToInstance = async function connectToInstance (app_name) {
        const app_info = await this.#ipc_stub({
            method: 'connectToInstance',
            parameters: {
                app_name,
            },
        });

        return AppConnection.from(app_info, this.puter, {
            messageTarget: this.messageTarget,
            appInstanceID: this.appInstanceID,
        });
    };

    /**
     * The connection to the app that launched this one, or `null` when there
     * is no parent app.
     *
     * @returns {AppConnection | null}
     */
    parentApp () {
        return this.#parentAppConnection;
    }

    /**
     * Creates and shows a window. Resolves to a handle whose `id` the
     * `setWindow*` methods accept. `callback` is vestigial and never invoked.
     *
     * @param {WindowOptions} [options]
     * @param {unknown} [callback] ignored
     * @returns {Promise<WindowHandle>}
     */
    createWindow (options, callback) {
        return new Promise((resolve) => {
            this.#postMessageWithCallback('createWindow', (res) => {
                resolve(res.window);
            }, { options: options ?? {} });
        });
    };

    // Menubar
    menubar () {
        // Remove previous style tag
        document.querySelectorAll('style.puter-stylesheet').forEach(function (el) {
            el.remove();
        });

        // Add new style tag
        const style = document.createElement('style');
        style.classList.add('puter-stylesheet');
        style.innerHTML = `
        .--puter-menubar {
            border-bottom: 1px solid #e9e9e9;
            background-color: #fbf9f9;
            padding-top: 3px;
            padding-bottom: 2px;
            display: inline-block;
            position: fixed;
            top: 0;
            width: 100%;
            margin: 0;
            padding: 0;
            height: 31px;
            font-family: Arial, Helvetica, sans-serif;
            font-size: 13px;
            z-index: 9999;
        }
        
        .--puter-menubar, .--puter-menubar * {
            user-select: none;
            -webkit-user-select: none;
            cursor: default;
        }
        
        .--puter-menubar .dropdown-item-divider>hr {
            margin-top: 5px;
            margin-bottom: 5px;
            border-bottom: none;
            border-top: 1px solid #00000033;
        }
        
        .--puter-menubar>li {
            display: inline-block;
            padding: 10px 5px;
        }
        
        .--puter-menubar>li>ul {
            display: none;
            z-index: 999999999999;
            list-style: none;
            background-color: rgb(233, 233, 233);
            width: 200px;
            border: 1px solid #e4ebf3de;
            box-shadow: 0px 0px 5px #00000066;
            padding-left: 6px;
            padding-right: 6px;
            padding-top: 4px;
            padding-bottom: 4px;
            color: #333;
            border-radius: 4px;
            padding: 2px;
            min-width: 200px;
            margin-top: 5px;
            position: absolute;
        }
        
        .--puter-menubar .menubar-item {
            display: block;
            line-height: 24px;
            margin-top: -7px;
            text-align: center;
            border-radius: 3px;
            padding: 0 5px;
        }
        
        .--puter-menubar .menubar-item-open {
            background-color: rgb(216, 216, 216);
        }
        
        .--puter-menubar .dropdown-item {
            padding: 5px;
            padding: 5px 30px;
            list-style-type: none;
            user-select: none;
            font-size: 13px;
        }
        
        .--puter-menubar .dropdown-item-icon, .--puter-menubar .dropdown-item-icon-active {
            pointer-events: none;
            width: 18px;
            height: 18px;
            margin-left: -23px;
            margin-bottom: -4px;
            margin-right: 5px;
        }
        .--puter-menubar .dropdown-item-disabled .dropdown-item-icon{
            display: inline-block !important;
        }
        .--puter-menubar .dropdown-item-disabled .dropdown-item-icon-active{
            display: none !important;
        }
        .--puter-menubar .dropdown-item-icon-active {
            display:none;
        }
        .--puter-menubar .dropdown-item:hover .dropdown-item-icon{
            display: none;
        }
        .--puter-menubar .dropdown-item:hover .dropdown-item-icon-active{
            display: inline-block;
        }
        .--puter-menubar .dropdown-item-hide-icon .dropdown-item-icon, .--puter-menubar .dropdown-item-hide-icon .dropdown-item-icon-active{
            display: none !important;
        }
        .--puter-menubar .dropdown-item a {
            color: #333;
            text-decoration: none;
        }
        
        .--puter-menubar .dropdown-item:hover, .--puter-menubar .dropdown-item:hover a {
            background-color: rgb(59 134 226);
            color: white;
            border-radius: 4px;
        }
        
        .--puter-menubar .dropdown-item-disabled, .--puter-menubar .dropdown-item-disabled:hover {
            opacity: 0.5;
            background-color: transparent;
            color: initial;
            cursor: initial;
            pointer-events: none;
        }
        
        .--puter-menubar .menubar * {
            user-select: none;
        }                
        `;
        let head = document.head || document.getElementsByTagName('head')[0];
        head.appendChild(style);

        document.addEventListener('click', function (e) {
            // Don't hide if clicking on disabled item
            if ( e.target.classList.contains('dropdown-item-disabled') )
            {
                return false;
            }
            // Hide open menus
            if ( ! (e.target).classList.contains('menubar-item') ) {
                document.querySelectorAll('.menubar-item.menubar-item-open').forEach(function (el) {
                    el.classList.remove('menubar-item-open');
                });

                document.querySelectorAll('.dropdown').forEach(el => el.style.display = 'none');
            }
        });

        // When focus is gone from this window, hide open menus
        window.addEventListener('blur', function (e) {
            document.querySelectorAll('.dropdown').forEach(function (el) {
                el.style.display = 'none';
            });
            document.querySelectorAll('.menubar-item.menubar-item-open').forEach(el => el.classList.remove('menubar-item-open'));
        });

        // Returns the siblings of the element
        const siblings = function (e) {
            const siblings = [];

            // if no parent, return empty list
            if ( ! e.parentNode ) {
                return siblings;
            }

            // first child of the parent node
            let sibling  = e.parentNode.firstChild;

            // get all other siblings
            while ( sibling ) {
                if ( sibling.nodeType === 1 && sibling !== e ) {
                    siblings.push(sibling);
                }
                sibling = sibling.nextSibling;
            }
            return siblings;
        };

        // Open dropdown
        document.querySelectorAll('.menubar-item').forEach(el => el.addEventListener('mousedown', function (e) {
            // Hide all other menus
            document.querySelectorAll('.dropdown').forEach(function (el) {
                el.style.display = 'none';
            });

            // Remove open class from all menus, except this menu that was just clicked
            document.querySelectorAll('.menubar-item.menubar-item-open').forEach(function (el) {
                if ( el != e.target )
                {
                    el.classList.remove('menubar-item-open');
                }
            });

            // If menu is already open, close it
            if ( this.classList.contains('menubar-item-open') ) {
                document.querySelectorAll('.menubar-item.menubar-item-open').forEach(function (el) {
                    el.classList.remove('menubar-item-open');
                });
            }

            // If menu is not open, open it
            else if ( ! e.target.classList.contains('dropdown-item') ) {
                this.classList.add('menubar-item-open');

                // show all sibling
                siblings(this).forEach(function (el) {
                    el.style.display = 'block';
                });
            }

        }));

        // If a menu is open, and you hover over another menu, open that menu
        document.querySelectorAll('.--puter-menubar .menubar-item').forEach(el => el.addEventListener('mouseover', function (e) {
            const open_menus = document.querySelectorAll('.menubar-item.menubar-item-open');
            if ( open_menus.length > 0 && open_menus[0] !== e.target ) {
                e.target.dispatchEvent(new Event('mousedown'));
            }
        }));
    };

    /**
     * @overload
     * @param {'localeChanged'} eventName
     * @param {(data: { language: string }) => void} callback
     * @returns {undefined}
     */
    /**
     * @overload
     * @param {'themeChanged'} eventName
     * @param {(data: ThemeData) => void} callback
     * @returns {undefined}
     */
    /**
     * @overload
     * @param {'connection'} eventName
     * @param {(data: ConnectionEvent) => void} callback
     * @returns {undefined}
     */
    /**
     * Listens for a broadcast from Puter. A broadcast that already happened is
     * replayed to the handler immediately with its most recent value.
     *
     * - `localeChanged` — on startup and when the user's locale changes.
     * - `themeChanged` — deprecated and never sent.
     * - `connection` — when another app asks to connect to this one.
     *
     * @param {string} eventName
     * @param {(data: unknown) => void} callback
     * @returns {undefined}
     */
    on (eventName, callback) {
        super.on(eventName, callback);
        // If we already received a broadcast for this event, run the callback immediately
        if ( this.#eventNames.includes(eventName) && this.#lastBroadcastValue.has(eventName) ) {
            callback(this.#lastBroadcastValue.get(eventName));
        }
    }

    #showTime = null;
    #hideTimeout = null;

    /**
     * Covers the screen with a spinner overlay. Nested calls share one
     * spinner, which goes away once every caller has hidden it.
     *
     * @param {string} [html] message under the spinner; defaults to "Working..."
     * @returns {void}
     */
    showSpinner (html) {
        if ( this.#overlayActive ) return;

        // Create and add stylesheet for spinner if it doesn't exist
        if ( ! document.getElementById('puter-spinner-styles') ) {
            const styleSheet = document.createElement('style');
            styleSheet.id = 'puter-spinner-styles';
            styleSheet.textContent = `
                .puter-loading-spinner {
                    width: 50px;
                    height: 50px;
                    border: 5px solid #f3f3f3;
                    border-top: 5px solid #3498db;
                    border-radius: 50%;
                    animation: spin 1s linear infinite;
                    margin-bottom: 10px;
                }
    
                .puter-loading-text {
                    font-family: Arial, sans-serif;
                    font-size: 16px;
                    margin-top: 10px;
                    text-align: center;
                    width: 100%;
                }
    
                @keyframes spin {
                    0% { transform: rotate(0deg); }
                    100% { transform: rotate(360deg); }
                }
    
                .puter-loading-container {
                    display: flex;
                    flex-direction: column;
                    align-items: center;
                    justify-content: center;
                    min-height: 120px; 
                    background: #ffffff; 
                    border-radius: 10px;
                    padding: 20px;
                    min-width: 120px;
                }
            `;
            document.head.appendChild(styleSheet);
        }

        const overlay = document.createElement('div');
        overlay.classList.add('puter-loading-overlay');

        const styles = {
            position: 'fixed',
            top: '0',
            left: '0',
            width: '100%',
            height: '100%',
            backgroundColor: 'rgba(255, 255, 255, 0.8)',
            zIndex: '2147483647',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            pointerEvents: 'all',
        };

        Object.assign(overlay.style, styles);

        // Create container for spinner and text
        const container = document.createElement('div');
        container.classList.add('puter-loading-container');

        // Add spinner and text
        container.innerHTML = `
            <div class="puter-loading-spinner"></div>
            <div class="puter-loading-text">${html ?? 'Working...'}</div>
        `;

        overlay.appendChild(container);
        document.body.appendChild(overlay);

        this.#overlayActive = true;
        this.#showTime = Date.now(); // Add show time tracking
        this.#overlayTimer = setTimeout(() => {
            this.#overlayTimer = null;
        }, 1000);
    }

    /**
     * Hides the spinner shown by `showSpinner`.
     *
     * @returns {void}
     */
    hideSpinner () {
        if ( ! this.#overlayActive ) return;

        if ( this.#overlayTimer ) {
            clearTimeout(this.#overlayTimer);
            this.#overlayTimer = null;
        }

        // Calculate how long the spinner has been shown
        const elapsedTime = Date.now() - this.#showTime;
        const remainingTime = Math.max(0, 1200 - elapsedTime);

        // If less than 1 second has passed, delay the hide
        if ( remainingTime > 0 ) {
            if ( this.#hideTimeout ) {
                clearTimeout(this.#hideTimeout);
            }

            this.#hideTimeout = setTimeout(() => {
                this.#removeSpinner();
            }, remainingTime);
        } else {
            this.#removeSpinner();
        }
    }

    // Add private method to handle spinner removal
    #removeSpinner () {
        const overlay = document.querySelector('.puter-loading-overlay');
        if ( overlay ) {
            overlay.parentNode?.removeChild(overlay);
        }

        this.#overlayActive = false;
        this.#showTime = null;
        this.#hideTimeout = null;
    }

    isWorkingActive () {
        return this.#overlayActive;
    }

    /**
     * Gets the current language/locale code (e.g., 'en', 'fr', 'es').
     *
     * @returns {Promise<string>} A promise that resolves with the current language code.
     *
     * @example
     * const currentLang = await puter.ui.getLanguage();
     * console.log(`Current language: ${currentLang}`); // e.g., "Current language: fr"
     */
    getLanguage () {
        // resolve with the current language code if in GUI environment
        if ( this.env === 'gui' ) {
            // resolve with the current language code
            return new Promise((resolve) => {
                resolve(window.locale);
            });
        }

        return new Promise((resolve) => {
            this.#postMessageWithCallback('getLanguage', resolve, {});
        });
    }
}

/**
 * The public face of the module: derived from the class, with the internal
 * `puter` handle, the legacy `authToken` accessor, and the desktop plumbing
 * omitted.
 *
 * @typedef {import('../lib/types.js').OmitMembers<
 *     typeof UIModule,
 *     'puter' | 'authToken' | 'util' | 'messageTarget'
 *     | 'itemWatchCallbackFunctions' | 'appInstanceID' | 'parentInstanceID'
 *     | 'mouseX' | 'mouseY'
 * >} UIConstructor
 */

export const UI = /** @type {UIConstructor} */ (UIModule);

export default UI;
