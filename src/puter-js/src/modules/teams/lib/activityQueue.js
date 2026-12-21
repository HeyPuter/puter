import { fetchUrl } from '../../../lib/networkUtils.js';
import { PuterJSError } from '../../../lib/PuterJSError.js';
import { sendKeepalive } from '../../../lib/sendKeepalive.js';

/** @typedef {import('../../../index.js').Puter} Puter */
/** @typedef {import('../types.js').TeamActivityEvent} TeamActivityEvent */
/** @typedef {{ event: TeamActivityEvent, bytes: number }} ActivityEvent */
/**
 * An event with the token of the account it happened under and the route it goes to.
 *
 * @typedef {ActivityEvent & { authToken?: string, route: string, tried?: boolean }} WaitingEvent
 */
/**
 * `status` 0 means no response came; `error` says why.
 *
 * @typedef {{ status: number, payload?: unknown, error?: unknown }} Outcome
 */

export const FLUSH_DELAY_MS = 10_000;
export const RETRY_DELAY_MS = 5_000;
export const MAX_BATCH_EVENTS = 50;
/** Under the 64 KB that browsers and the server accept, envelope included. */
export const MAX_BATCH_BYTES = 60_000;
/** Past this many the oldest are dropped. */
export const MAX_WAITING = 500;
const SEND_TIMEOUT_MS = 30_000;
/** Where the one-argument `reportActivity(events)` sends, for one release. */
export const LEGACY_ROUTE = '/teams/audit/events';

/**
 * @param {string} uidSegment An encoded team uid.
 * @returns {string}
 */
export const activityRoute = uidSegment => `/teams/${uidSegment}/activity/events`;

/**
 * Takes the next request's events off the front of `waiting`, at least one:
 * they share one token and route, and fit in one request.
 *
 * @param {WaitingEvent[]} waiting
 * @returns {WaitingEvent[]}
 */
const takeBatch = (waiting) => {
    const { authToken, route } = waiting[0];
    let bytes = 0;
    let count = 0;
    for ( const next of waiting.slice(0, MAX_BATCH_EVENTS) ) {
        bytes += next.bytes + 1;
        if ( next.authToken !== authToken || next.route !== route || (count > 0 && bytes > MAX_BATCH_BYTES) ) break;
        count++;
    }
    return waiting.splice(0, count);
};

/**
 * Sends one batch under its own token, never the live one. Doesn't reject, and
 * opens no sign-in.
 *
 * @param {Puter} puter
 * @param {WaitingEvent[]} batch
 * @param {{ keepalive?: boolean }} [options]
 * @returns {Promise<Outcome>}
 */
const send = async (puter, batch, { keepalive = false } = {}) => {
    const { authToken, route } = batch[0];
    const body = { events: batch.map(({ event }) => event) };
    let response;
    try {
        response = keepalive
            ? await sendKeepalive(puter, 'POST', route, {
                body,
                authToken,
                signal: AbortSignal.timeout?.(SEND_TIMEOUT_MS),
            })
            : await fetchUrl(`${puter.APIOrigin}${route}`, {
                method: 'POST',
                authToken,
                interactiveReauth: false,
                retry: false,
                timeout: SEND_TIMEOUT_MS,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                puter,
                logContext: { service: 'teams', operation: 'reportActivity', params: {} },
            });
    } catch ( error ) {
        return { status: 0, error };
    }
    try {
        return { status: response.status, payload: await response.json() };
    } catch {
        return { status: response.status };
    }
};

/**
 * @param {string | undefined} authToken
 * @param {string} route
 */
const unrecordedKey = (authToken, route) => `${authToken}\n${route}`;

/** @param {Outcome} outcome */
const isTransient = ({ status }) => status === 0 || status === 429 || status >= 500;

/** @param {Outcome} outcome */
const isUnrecorded = ({ payload }) =>
    /** @type {{ recorded?: boolean } | null | undefined} */ (payload)?.recorded === false;

/**
 * Whether the app itself may not report. Other refusals are about the account.
 *
 * @param {Outcome} outcome
 */
const isAppRefused = ({ status, payload }) =>
    status === 403 &&
    /** @type {{ code?: string } | null | undefined} */ (payload)?.code === 'audit_app_not_allowed';

/**
 * Sends events at once, for runtimes without a page to batch for. The retry is
 * immediate, so no timer holds the process open.
 *
 * @param {Puter} puter
 * @param {ActivityEvent[]} events
 * @param {string} route
 * @returns {Promise<void>}
 */
export async function sendActivity (puter, events, route) {
    const authToken = puter.authToken ?? undefined;
    const waiting = events.map(event => ({ ...event, authToken, route }));
    while ( waiting.length > 0 ) {
        const batch = takeBatch(waiting);
        let outcome = await send(puter, batch);
        if ( isTransient(outcome) ) outcome = await send(puter, batch);
        if ( isUnrecorded(outcome) ) return;
        if ( outcome.status < 200 || outcome.status >= 300 ) {
            throw outcome.error || outcome.payload
                ? PuterJSError.from(outcome.error ?? outcome.payload)
                : new PuterJSError(`Request failed with status ${outcome.status}`, 'unknown_error');
        }
    }
}

/**
 * Activity waiting to be sent from a page: together after a delay, and at once
 * when a request is full or the page is hidden or closed. A failed delivery is
 * tried once more, then dropped.
 */
export class ActivityQueue {
    /** @type {Puter} */
    #puter;
    /** @type {WaitingEvent[]} */
    #waiting = [];
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    #timer;
    #sending = false;
    #backingOff = false;
    #watching = false;
    /** This app may not report, whoever is signed in. */
    #refused = false;
    /** Token and route pairs the server said it doesn't record. */
    #unrecorded = new Set();

    /** @param {Puter} puter */
    constructor (puter) {
        this.#puter = puter;
    }

    /**
     * @param {ActivityEvent[]} events
     * @param {string} route
     */
    add (events, route) {
        const { authToken } = this.#puter;
        if ( ! authToken || this.#refused || this.#unrecorded.has(unrecordedKey(authToken, route)) ) return;
        this.#watch();
        this.#waiting.push(...events.map(event => ({ ...event, authToken, route })));
        this.#trim();
        if ( this.#sending || this.#backingOff ) return;
        if ( this.#waiting.length >= MAX_BATCH_EVENTS ) {
            void this.#drain();
        } else if ( this.#timer === undefined ) {
            this.#drainIn(FLUSH_DELAY_MS);
        }
    }

    #watch () {
        if ( this.#watching ) return;
        this.#watching = true;
        globalThis.document?.addEventListener('visibilitychange', () => {
            if ( document.visibilityState === 'hidden' ) this.#sendAll();
        });
        globalThis.addEventListener?.('pagehide', () => this.#sendAll());
        // The account that is leaving may lose its token soon.
        this.#puter.onAuthStateChanged(() => {
            const { authToken } = this.#puter;
            if ( this.#waiting.some(event => event.authToken !== authToken) ) void this.#drain();
        });
    }

    #trim () {
        this.#waiting.splice(0, this.#waiting.length - MAX_WAITING);
    }

    /** @param {number} delay */
    #drainIn (delay) {
        this.#clearTimer();
        this.#timer = setTimeout(() => void this.#drain(), delay);
        this.#timer.unref?.();
    }

    #clearTimer () {
        clearTimeout(this.#timer);
        this.#timer = undefined;
        this.#backingOff = false;
    }

    /** Sends everything waiting, one request at a time. */
    async #drain () {
        if ( this.#sending ) return;
        this.#clearTimer();
        this.#sending = true;
        let delivered = true;
        while ( delivered && this.#waiting.length > 0 ) {
            delivered = await this.#deliver(takeBatch(this.#waiting));
        }
        this.#sending = false;
    }

    /** Sends everything waiting now: the page may not run again. */
    #sendAll () {
        this.#clearTimer();
        while ( this.#waiting.length > 0 ) {
            void this.#deliver(takeBatch(this.#waiting), { closing: true });
        }
    }

    /**
     * @param {WaitingEvent[]} batch
     * @param {{ closing?: boolean }} [options]
     * @returns {Promise<boolean>} False when it should be tried again later.
     */
    async #deliver (batch, { closing = false } = {}) {
        // Some browsers refuse a keepalive request that needs a CORS preflight,
        // so a retry goes without.
        const keepalive = closing || ! batch.some(({ tried }) => tried);
        const outcome = await send(this.#puter, batch, { keepalive });
        if ( isTransient(outcome) && ! this.#refused ) {
            this.#waiting.unshift(...batch
                .filter(({ tried }) => ! tried)
                .map(event => ({ ...event, tried: true })));
            this.#trim();
            if ( this.#waiting.length > 0 ) {
                this.#drainIn(RETRY_DELAY_MS);
                this.#backingOff = true;
            }
            return false;
        }
        if ( isAppRefused(outcome) ) {
            this.#refused = true;
            this.#waiting = [];
        } else if ( isUnrecorded(outcome) ) {
            const { authToken, route } = batch[0];
            this.#unrecorded.add(unrecordedKey(authToken, route));
            this.#waiting = this.#waiting.filter(event => event.authToken !== authToken || event.route !== route);
        }
        return true;
    }
}
