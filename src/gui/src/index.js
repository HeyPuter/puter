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

import { resolveAPIOrigin } from './util/apiOrigin.js';

window.puter_gui_enabled = true;

/**
 * Initializes and configures the GUI (Graphical User Interface) settings based on the provided options.
 *
 * The function sets global variables in the window object for various settings such as origins and domain names.
 * It also handles loading different resources depending on the environment (development or production).
 *
 * @param {Object} options - Configuration options to initialize the GUI.
 * @param {string} [options.gui_origin='https://puter.com'] - The origin URL for the GUI.
 * @param {string} [options.api_origin='https://api.puter.com'] - The origin URL for the API.
 * @param {number} [options.max_item_name_length=500] - Maximum allowed length for an item name.
 * @param {boolean} [options.require_email_verification_to_publish_website=true] - Flag to decide whether email verification is required to publish a website.
 * @param {boolean} [options.disable_temp_users=false] - Flag to disable auto-generated temporary users.
 *
 * @property {string} [options.app_domain] - Extracted domain name from gui_origin. It's derived automatically if not provided.
 * @property {string} [window.gui_env] - The environment in which the GUI is running (e.g., "dev" or "prod").
 *
 * @returns {Promise<void>} Returns a promise that resolves when initialization and resource loading are complete.
 *
 * @example
 * window.gui({
 *     gui_origin: 'https://myapp.com',
 *     api_origin: 'https://myapi.com',
 *     max_item_name_length: 250
 * });
 */

window.gui = async (options) => {
    options = options ?? {};
    // app_origin is deprecated, use gui_origin instead
    window.gui_params = options;
    window.gui_origin = options.gui_origin ?? options.app_origin ?? 'https://puter.com';
    window.app_domain = options.app_domain ?? new URL(window.gui_origin).hostname;
    window.hosting_domain = options.hosting_domain ?? 'puter.site';
    // Only a Puter served from the developer's machine may take its API origin
    // from the URL or a past boot; see resolveAPIOrigin.
    const configuredOrigin = options.api_origin ?? 'https://api.puter.com';
    window.api_origin = resolveAPIOrigin({
        configuredOrigin,
        guiOrigin: window.location.origin,
        urlOrigin: new URLSearchParams(window.location.search).get('api_origin'),
        storedOrigin: localStorage.getItem('api_origin'),
    });
    // A local override sticks across reloads, since only the first boot has it in the URL.
    if ( window.api_origin === configuredOrigin ) {
        localStorage.removeItem('api_origin');
    } else {
        localStorage.setItem('api_origin', window.api_origin);
    }
    // Must be set before the SDK loads below: a signed-in SDK opens its socket
    // as soon as it loads, to its default origin (api.puter.com) if this isn't set.
    window.PUTER_API_ORIGIN = window.api_origin;
    window.max_item_name_length = options.max_item_name_length ?? 500;
    window.require_email_verification_to_publish_website = options.require_email_verification_to_publish_website ?? true;
    // window.disable_temp_users might be set somewhere else, so we need to check if it is already set and if not, use the value from the options
    window.disable_temp_users = window.disable_temp_users || (options.disable_temp_users ?? false);
    window.co_isolation_enabled = options.co_isolation_enabled;
    window.teams_ui = options.teams_ui ?? false;

    // A popup a first-party page frames answers it before the SDK loads, so
    // the page knows the frame wasn't refused.
    window.start_popup_frame?.(options.embed_host_origin);

    // DEV: Load the initgui.js file if we are in development mode
    if ( !window.gui_env || window.gui_env === 'dev' ) {
        await window.loadScript('/sdk/puter.dev.js');
    }

    if ( window.gui_env === 'dev2' ) {
        await window.loadScript('/puter.js/v2');
        await window.loadCSS('/dist/bundle.min.css');
    }

    // PROD: load the minified bundles if we are in production mode
    // note: the order of the bundles is important
    // note: Build script will prepend `window.gui_env="prod"` to the top of the file
    else if ( window.gui_env === 'prod' ) {
        // This stuff is now handled in the backend in PuterHomepageService

        await window.loadScript(options.puterjs_bundle ?? 'https://js.puter.com/v2/');
        // Load the minified bundles
        // await window.loadCSS('/dist/bundle.min.css');
    }

    // Load the captcha script alongside the GUI rather than ahead of it.
    // Nothing during boot needs it — the challenge modal polls for the
    // global and the signup form is opened long after — so awaiting it here
    // only put a third-party round trip in front of every page load. Skipped
    // entirely when no site key is configured, since every consumer gates on
    // one.
    if ( options.turnstileSiteKey ) {
        window.loadScript('https://challenges.cloudflare.com/turnstile/v0/api.js', { defer: true })
            .catch(error => console.debug('Captcha script unavailable:', error));
    }

    // 🚀 Launch the GUI 🚀
    window.initgui(options);
};

/**
* Dynamically loads an external JavaScript file.
* @param {string} url The URL of the external script to load.
* @param {Object} [options] Optional configuration for the script.
* @param {boolean} [options.isModule] Whether the script is a module.
* @param {boolean} [options.defer] Whether the script should be deferred.
* @param {Object} [options.dataAttributes] An object containing data attributes to add to the script element.
* @returns {Promise} A promise that resolves once the script has loaded, or rejects on error.
*/
window.loadScript = async function (url, options = {}) {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = url;

        // Set default script loading behavior
        script.async = true;

        // Handle if it is a module
        if ( options.isModule ) {
            script.type = 'module';
        }

        // Handle defer attribute
        if ( options.defer ) {
            script.defer = true;
            script.async = false; // When "defer" is true, "async" should be false as they are mutually exclusive
        }

        // Add arbitrary data attributes
        if ( options.dataAttributes && typeof options.dataAttributes === 'object' ) {
            for ( const [key, value] of Object.entries(options.dataAttributes) ) {
                script.setAttribute(`data-${key}`, value);
            }
        }

        // Resolve the promise when the script is loaded
        script.onload = () => resolve();

        // Reject the promise if there's an error during load
        script.onerror = (error) => reject(new Error(`Failed to load script at url: ${url}`));

        // Append the script to the body
        document.body.appendChild(script);
    });
};

/**
* Dynamically loads an external CSS file.
* @param {string} url The URL of the external CSS to load.
* @returns {Promise} A promise that resolves once the CSS has loaded, or rejects on error.
*/
window.loadCSS = async function (url) {
    return new Promise((resolve, reject) => {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = url;

        link.onload = () => {
            resolve();
        };

        link.onerror = (error) => {
            reject(new Error(`Failed to load CSS at url: ${url}`));
        };

        document.head.appendChild(link);
    });
};
console.log(
    "%c⚠️Warning⚠️\n%cPlease refrain from adding or pasting any sort of code here, as doing so could potentially compromise your account. \nYou don't get what you intended anyway, but the hacker will! \n\n%cFor further information please visit https://developer.chrome.com/blog/self-xss",
    "color:red; font-size:2rem; display:block; margin-left:0; margin-bottom: 20px; background: black; width: 100%; margin-top:20px; font-family: 'Helvetica Neue', HelveticaNeue, Helvetica, Arial, sans-serif;",
    "font-size:1rem; font-family: 'Helvetica Neue', HelveticaNeue, Helvetica, Arial, sans-serif;",
    "font-size:0.9rem; font-family: 'Helvetica Neue', HelveticaNeue, Helvetica, Arial, sans-serif;",
);
