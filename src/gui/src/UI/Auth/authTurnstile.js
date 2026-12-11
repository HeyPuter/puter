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

// The Turnstile captcha of an auth form. Interaction-only, so it shows only
// when Cloudflare wants the user to do something.

const TURNSTILE_POLL_MS = 100;
// How long a submit waits for the captcha script before calling it blocked.
const SCRIPT_WAIT_MS = 10_000;
// The error codes Turnstile retries on its own: challenge timeouts, a failed
// iframe load and generic challenge failures. Any other failure is final.
const RETRIED_ERRORS = /^(1106|2005|300|600)/;

/**
 * The widget's place in a form, above the submit button.
 *
 * @param {string} siteKey
 * @returns {string}
 */
export const turnstileHtml = (siteKey) => '<div class="auth-turnstile">'
    + `<div class="cf-turnstile" data-sitekey="${html_encode(siteKey)}" data-appearance="interaction-only"></div>`
    + '</div>';

/**
 * Renders the widget placed by `turnstileHtml` once the captcha script has
 * loaded (index.js loads it when a site key is configured).
 *
 * @param {jQuery} $form
 * @param {string} siteKey
 * @param {() => boolean} isClosed Stops waiting for the script once the form is gone.
 * @returns {{ waitForToken: (onStatus?: (key: string) => void) => Promise<string>, reset: () => void }}
 *   `waitForToken` settles with the current token, or once the widget produces
 *   one; it rejects with the i18n key of what went wrong (`captcha_failed`,
 *   `captcha_timeout`, `captcha_unsupported`, `captcha_unavailable`). While it
 *   waits, `onStatus` gets the i18n key of what the user should see:
 *   `captcha_checking`, or `captcha_interactive` while Cloudflare wants a click.
 *   `reset` asks for a fresh token, for a retry.
 */
export const mountTurnstile = ($form, siteKey, isClosed) => {
    const $turnstile = $form.find('.cf-turnstile');
    let widget = null;
    let interactive = false;
    /** @type {((key: string) => void) | null} */
    let statusListener = null;
    const showStatus = () => statusListener?.(interactive ? 'captcha_interactive' : 'captcha_checking');
    const setInteractive = (value) => {
        interactive = value;
        showStatus();
    };

    // The token of this moment: pending until the widget answers, replaced
    // whenever the old answer stops being usable.
    let pending;
    let settled;
    let resolveToken;
    let rejectToken;
    const nextToken = () => {
        settled = false;
        pending = new Promise((resolve, reject) => {
            resolveToken = resolve;
            rejectToken = reject;
        });
        // A failure nobody is waiting for is not an unhandled rejection.
        pending.catch(() => {});
    };
    nextToken();

    const answer = (token) => {
        if ( settled ) nextToken();
        settled = true;
        resolveToken(token);
    };
    // When Turnstile retries on its own, a later submit waits on that retry
    // instead of seeing this failure again. Otherwise the failure stands
    // until the widget says something new.
    const failWith = (reason, { retries = true } = {}) => {
        if ( settled ) nextToken();
        settled = true;
        rejectToken(reason);
        if ( retries ) nextToken();
    };

    const render = () => {
        if ( ! $turnstile.length || isClosed() ) return;
        if ( ! window.turnstile ) {
            setTimeout(render, TURNSTILE_POLL_MS);
            return;
        }
        widget = window.turnstile.render($turnstile.get(0), {
            sitekey: siteKey,
            callback: answer,
            'expired-callback': nextToken,
            'error-callback': (code) => {
                failWith('captcha_failed', { retries: RETRIED_ERRORS.test(String(code)) });
                return true;
            },
            'timeout-callback': () => failWith('captcha_timeout'),
            'unsupported-callback': () => failWith('captcha_unsupported', { retries: false }),
            'before-interactive-callback': () => setInteractive(true),
            'after-interactive-callback': () => setInteractive(false),
        });
    };
    render();

    return {
        waitForToken: (onStatus) => {
            const waiting = widget !== null ? pending : Promise.race([
                pending,
                new Promise((_, reject) => {
                    setTimeout(() => {
                        if ( widget === null ) reject('captcha_unavailable');
                    }, SCRIPT_WAIT_MS);
                }),
            ]);
            if ( onStatus ) {
                statusListener = onStatus;
                showStatus();
                const stop = () => {
                    if ( statusListener === onStatus ) statusListener = null;
                };
                waiting.then(stop, stop);
            }
            return waiting;
        },
        reset: () => {
            try {
                if ( window.turnstile && widget !== null ) {
                    window.turnstile.reset(widget);
                    interactive = false;
                    nextToken();
                }
            } catch ( e ) {
                console.log(e);
            }
        },
    };
};
