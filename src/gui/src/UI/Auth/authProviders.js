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

// The "Sign in with Google" (and other identity provider) buttons of the
// login and signup screens. A button navigates to the provider's start route,
// which comes back to the page the flow started from.

import { get_oidc_return_to } from '../../helpers/authRedirect.js';
import { KNOWN_OIDC_PROVIDERS, OIDC_GENERIC_PROVIDER_ICON, humanizeOidcProviderId } from '../../util/openid.js';
import { offersFederatedSignInInPopup } from '../../util/popupAuth.js';

const GOOGLE_ICON = '<img alt="" src="data:image/webp;base64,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">';
const MICROSOFT_ICON = '<svg aria-hidden="true" viewBox="0 0 23 23" fill="none"><rect x="1" y="1" width="10" height="10" fill="#f25022"/><rect x="12" y="1" width="10" height="10" fill="#7fba00"/><rect x="1" y="12" width="10" height="10" fill="#00a4ef"/><rect x="12" y="12" width="10" height="10" fill="#ffb900"/></svg>';
const APPLE_ICON = '<svg aria-hidden="true" viewBox="0 0 384 512" fill="currentColor"><path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z"/></svg>';

const KNOWN = {
    google: { icon: GOOGLE_ICON, login: 'sign_in_with_google', signup: 'sign_up_with_google' },
    microsoft: { icon: MICROSOFT_ICON, login: 'sign_in_with_microsoft', signup: 'sign_up_with_microsoft' },
    apple: { icon: APPLE_ICON, login: 'sign_in_with_apple', signup: 'sign_up_with_apple' },
};

// Shown in this order whatever order the server lists them in.
const KNOWN_ORDER = ['google', 'microsoft', 'apple'];

/**
 * Whether this page may offer a federated sign-in at all. A federated hop
 * navigates a popup away and the provider returns it as a plain sign-in
 * popup, losing whatever the popup was opened to do (and, for a permission
 * prompt, handing the opener a token instead of a decision). A
 * cross-origin-isolated opener can only get the token through the session
 * relay, which the provider's return doesn't keep.
 *
 * @returns {boolean}
 */
export const mayOfferProviders = () => ! (window.embedded_in_popup
    && ( ! offersFederatedSignInInPopup(window.gui_action)
        || window.url_query_params?.get('cross_origin_isolated') === 'true'));

/**
 * The route a provider's sign-in starts at: the one its listing names, else
 * the core OIDC route.
 *
 * @param {string} provider
 * @param {{ startUrl?: unknown } | undefined} detail
 * @returns {string}
 */
const startRouteFor = (provider, detail) => (typeof detail?.startUrl === 'string' && detail.startUrl
    ? new URL(detail.startUrl, window.gui_origin).href
    : `${window.gui_origin}/auth/oidc/${encodeURIComponent(provider)}/start`);

/**
 * The URL that starts a provider's sign-in.
 *
 * @param {string} startRoute From {@link startRouteFor}.
 * @param {'login'|'signup'} kind
 * @param {string | undefined} referrer
 * @returns {string}
 */
export const providerStartUrl = (startRoute, kind, referrer) => {
    let url = `${startRoute}${startRoute.includes('?') ? '&' : '?'}flow=${kind}`;
    // Return to the interface the flow started from (the backend whitelists the path).
    const return_to = get_oidc_return_to();
    if ( return_to ) url += `&return_to=${encodeURIComponent(return_to)}`;
    if ( referrer ) url += `&referrer=${encodeURIComponent(referrer)}`;
    // A provider sign-in can create the account, so a signup link's code rides along.
    if ( window.signup_bonus_code ) url += `&bonusCode=${encodeURIComponent(window.signup_bonus_code)}`;
    if ( window.embedded_in_popup && window.url_query_params?.get('msg_id') ) {
        url += `&embedded_in_popup=true&msg_id=${encodeURIComponent(window.url_query_params.get('msg_id'))}`;
        if ( window.openerOrigin ) url += `&opener_origin=${encodeURIComponent(window.openerOrigin)}`;
    }
    return url;
};

/**
 * @typedef {Object} ProviderListing
 * @property {string[]} [providers]
 * @property {{ id: string, label?: string, startUrl?: string }[]} [details]
 * @property {boolean} [signupOidcOnly]
 */

/** @type {WeakMap<import('./authFlow.js').AuthFlow, Promise<ProviderListing | null>>} */
const lookups = new WeakMap();

/**
 * One provider listing, or null when it isn't served or doesn't parse.
 *
 * @param {string} path
 * @returns {Promise<ProviderListing | null>}
 */
const fetchListing = async (path) => {
    try {
        const res = await fetch(`${window.api_origin}${path}`);
        if ( ! res.ok ) return null;
        const data = await res.json();
        return Array.isArray(data?.providers) ? data : null;
    } catch {
        return null;
    }
};

const CORE_PROVIDERS_PATH = '/auth/oidc/providers';

/**
 * The configured providers, looked up once per auth flow so moving between
 * its screens draws them straight away instead of after another round trip.
 * Asks the listing the server names in `gui_params.signInProvidersPath`, and
 * core's when the server names none or the named one isn't served.
 *
 * @param {import('./authFlow.js').AuthFlow} flow
 */
const lookUpProviders = (flow) => {
    let lookup = lookups.get(flow);
    if ( ! lookup ) {
        const named = window.gui_params?.signInProvidersPath;
        lookup = named && named !== CORE_PROVIDERS_PATH
            ? (async () => await fetchListing(named) ?? await fetchListing(CORE_PROVIDERS_PATH))()
            : fetchListing(CORE_PROVIDERS_PATH);
        lookups.set(flow, lookup);
    }
    return lookup;
};

// How long a form waits for the listing before going on without it.
export const PROVIDERS_WAIT_MS = 1500;

/**
 * The providers this page may offer, in display order, each with the route
 * its sign-in starts at; null when there are none or the listing failed.
 *
 * @param {import('./authFlow.js').AuthFlow} flow
 */
const offeredProviders = async (flow) => {
    if ( ! mayOfferProviders() ) return null;
    const data = await lookUpProviders(flow);
    if ( ! Array.isArray(data?.providers) ) return null;
    const details = Array.isArray(data.details) ? data.details : [];
    const detailFor = (provider) => details.find((d) => d?.id === provider);
    /** @type {Map<string, string>} */
    const routes = new Map();
    for ( const provider of [
        ...KNOWN_ORDER.filter((known) => data.providers.includes(known)),
        ...data.providers.filter((listed) => ! KNOWN_OIDC_PROVIDERS.includes(listed)),
    ] ) {
        try {
            routes.set(provider, startRouteFor(provider, detailFor(provider)));
        } catch {
            // Listed with a route that is no URL: left out.
        }
    }
    return routes.size ? { routes, detailFor, signupOidcOnly: data.signupOidcOnly === true } : null;
};

/**
 * Whether this page can offer `provider`. False too when the listing isn't
 * known within `waitMs`, so ask again later rather than keep the answer.
 *
 * @param {import('./authFlow.js').AuthFlow} flow
 * @param {string} provider
 * @param {number} [waitMs]
 * @returns {Promise<boolean>}
 */
export const providerOffered = async (flow, provider, waitMs = PROVIDERS_WAIT_MS) => {
    let timer;
    try {
        const offered = await Promise.race([
            offeredProviders(flow),
            new Promise((resolve) => {
                timer = setTimeout(resolve, waitMs, null);
            }),
        ]);
        return !! offered?.routes.has(provider);
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
};

/**
 * Fills `$list` with a button for each configured provider. A self-hosted
 * instance's own provider gets a generic button.
 *
 * @param {jQuery} $list Where the buttons go.
 * @param {object} opts
 * @param {'login'|'signup'} opts.kind
 * @param {() => string | undefined} opts.referrer Read when a button is pressed.
 * @param {import('./authFlow.js').AuthFlow} opts.flow The flow showing `$list`.
 * @param {{ provider: string, label: string }} [opts.only] Draws this provider
 *   alone, as the way to continue.
 * @returns {Promise<{ providers: string[], signupOidcOnly: boolean } | null>}
 *   Null when none are offered here or the lookup failed. Never rejects.
 */
export async function renderProviderButtons ($list, { kind, referrer, flow, only }) {
    let offered;
    try {
        offered = await offeredProviders(flow);
    } catch {
        return null;
    }
    const shown = [...(offered?.routes.keys() ?? [])].filter((provider) => ! only || provider === only.provider);
    if ( ! shown.length ) return null;

    let h = '';
    for ( const provider of shown ) {
        const known = KNOWN[provider];
        const listedLabel = offered.detailFor(provider)?.label;
        const name = (typeof listedLabel === 'string' && listedLabel) || only?.label || humanizeOidcProviderId(provider);
        let label;
        if ( only ) label = i18n('continue_with_provider', [name]);
        else if ( known ) label = i18n(known[kind]);
        else label = i18n(kind === 'login' ? 'sign_in_with_provider' : 'sign_up_with_provider', [name]);
        const icon = known ? known.icon : OIDC_GENERIC_PROVIDER_ICON;
        h += `<button type="button" class="dashboard-dialog-btn auth-provider-btn oidc-${known ? provider : 'custom'}-btn" data-provider="${html_encode(provider)}">`;
        h += `<span class="auth-provider-icon" aria-hidden="true">${icon}</span><span>${label}</span>`;
        h += '</button>';
    }
    $list.html(h);
    $list.on('click', '.auth-provider-btn', function () {
        // The pointer is already kept off these while busy; the keyboard isn't.
        if ( flow.isBusy() ) return;
        const startRoute = offered.routes.get($(this).attr('data-provider'));
        if ( ! startRoute ) return;
        const url = providerStartUrl(startRoute, kind, referrer());
        // A provider won't load in a frame, so the framing page opens this
        // in a popup instead. `unavailable` covers an SDK that can't.
        if ( window.embedded_in_frame ) {
            window.tell_popup_frame('provider', { url });
            window.tell_popup_frame('unavailable');
            return;
        }
        window.location.href = url;
    });
    return { providers: shown, signupOidcOnly: offered.signupOidcOnly };
}

/**
 * Marks a provider's button in `$list` as the one to use; with no provider,
 * or one that isn't listed, no button is marked.
 *
 * @param {jQuery} $list
 * @param {string} [provider]
 * @returns {boolean} Whether the provider has a button.
 */
export const suggestProviderButton = ($list, provider) => {
    const $buttons = $list.find('.auth-provider-btn').removeClass('auth-provider-btn-suggested');
    const $button = $buttons.filter((_, el) => el.getAttribute('data-provider') === provider);
    $button.addClass('auth-provider-btn-suggested');
    return $button.length > 0;
};
