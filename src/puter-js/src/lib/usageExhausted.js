// A response stamped `X-Puter-Usage: exhausted` was served after the account
// ran out of usage: key-value and filesystem calls keep working for a while
// on a reserve. The user is told at most once per interval per tab, and the
// call never waits on, or fails because of, the prompt.

import { promptUsageExhausted } from './upgradePrompt.js';

/** @typedef {import('./upgradePrompt.js').PromptingSdk & { APIOrigin?: string }} StampedSdk */

const PROMPTED_AT_KEY = 'puter.usageExhausted.promptedAt';
const PROMPT_INTERVAL_MS = 5 * 60_000;

const PROMPTING_ENVS = new Set(['web', 'app', 'gui']);
const USAGE_HEADER_LINE = /^x-puter-usage[ \t]*:([^\r\n]*)/gim;

/** When this tab last prompted, for runtimes whose session storage is missing or refused. */
let promptedAt = NaN;
let promptCheckPending = false;

/**
 * Whether a completed request's response carries the out-of-usage stamp.
 * Reads the whole header list: `getResponseHeader` logs an error in the
 * browser console for a header the response doesn't expose.
 *
 * @param {{ getAllResponseHeaders?: () => string }} xhr
 * @returns {boolean}
 */
export const carriesUsageExhausted = (xhr) => {
    const headers = typeof xhr?.getAllResponseHeaders === 'function' ? xhr.getAllResponseHeaders() : '';
    if ( typeof headers !== 'string' ) return false;
    for ( const [, value] of headers.matchAll(USAGE_HEADER_LINE) ) {
        if ( value.split(',').some((part) => part.trim().toLowerCase() === 'exhausted') ) return true;
    }
    return false;
};

/** @returns {number} The stored prompt time, or `NaN` when there is none to read. */
const readStoredPromptedAt = () => {
    try {
        const raw = globalThis.sessionStorage?.getItem(PROMPTED_AT_KEY);
        return typeof raw === 'string' && raw !== '' ? Number(raw) : NaN;
    } catch {
        return NaN;
    }
};

/**
 * Claims this tab's prompt, refusing when one was claimed within the
 * interval. Synchronous, so responses landing together prompt once.
 * A remembered time that is unreadable or in the future counts as expired.
 *
 * @param {number} [now]
 * @returns {boolean} Whether the caller may prompt.
 */
export const claimUsagePrompt = (now = Date.now()) => {
    const previous = [promptedAt, readStoredPromptedAt()]
        .filter((time) => Number.isFinite(time) && time <= now);
    if ( previous.length > 0 && now - Math.max(...previous) < PROMPT_INTERVAL_MS ) return false;
    promptedAt = now;
    try {
        globalThis.sessionStorage?.setItem(PROMPTED_AT_KEY, String(now));
    } catch {
        // A sandboxed frame refuses storage; the in-memory time still holds.
    }
    return true;
};

/**
 * Prompts the user, at most once per interval, when a completed request to
 * the Puter API was served after the account ran out of usage. Never throws,
 * and the prompt runs on a later task.
 *
 * @param {{ getAllResponseHeaders?: () => string }} xhr
 * @param {string} url The request's URL.
 * @param {StampedSdk} [puter] The SDK instance the request ran for; the
 *   global one when omitted.
 */
export const noteUsageExhausted = (xhr, url, puter = globalThis.puter) => {
    try {
        if ( ! PROMPTING_ENVS.has(/** @type {string} */ (puter?.env)) ) return;
        // Workers and other runtimes without a page have no one to show it to.
        if ( typeof globalThis.window === 'undefined' ) return;
        // A refusal after admission (a rate limit, a missing file) prompts for itself or not at all.
        if ( ! (xhr?.status >= 200 && xhr.status < 300) ) return;
        if ( ! carriesUsageExhausted(xhr) ) return;
        // Only the Puter API's stamp counts, not one a third-party server sends.
        if ( typeof puter?.APIOrigin !== 'string' ) return;
        // After a redirect, the server that answered is the one at `responseURL`.
        const answeredBy = typeof xhr.responseURL === 'string' && xhr.responseURL !== '' ? xhr.responseURL : url;
        if ( new URL(answeredBy).origin !== new URL(puter.APIOrigin).origin ) return;
        // One pending check at a time, and none while this tab's cooldown runs.
        const now = Date.now();
        if ( promptCheckPending ) return;
        if ( Number.isFinite(promptedAt) && now >= promptedAt && now - promptedAt < PROMPT_INTERVAL_MS ) return;
        promptCheckPending = true;
        setTimeout(() => {
            promptCheckPending = false;
            try {
                // Claimed here, so the call's own handlers never wait on session storage.
                if ( claimUsagePrompt() ) promptUsageExhausted(puter);
            } catch {
                // The call already succeeded; a prompt that fails changes nothing.
            }
        }, 0);
    } catch {
        // Same: nothing here may reach the request's own handlers.
    }
};
