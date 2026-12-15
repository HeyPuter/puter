import { PuterJSError } from '../../../lib/PuterJSError.js';

/** @typedef {import('../types.js').TeamActivityEvent} TeamActivityEvent */

const ACTION = /^[a-z0-9]+([._][a-z0-9]+)*$/;
const MAX_ACTION_LENGTH = 64;
const MAX_DETAILS_BYTES = 4096;
const TARGET_FIELDS = { type: 32, id: 128, name: 512 };

const encoder = new TextEncoder();

/**
 * @param {string} message
 * @returns {never}
 */
const refuse = (message) => {
    throw new PuterJSError(message, 'invalid_request');
};

/** @param {unknown} value */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `value` as it will be sent, so a later change by the caller has no effect.
 *
 * @param {unknown} value
 * @param {string} name
 * @returns {{ copy: unknown, bytes: number }}
 */
const snapshot = (value, name) => {
    let json;
    try {
        json = JSON.stringify(value);
    } catch {
        return refuse(`\`${name}\` must be JSON`);
    }
    return { copy: JSON.parse(json), bytes: encoder.encode(json).length };
};

/** @param {Record<string, unknown>} target */
const checkTarget = (target) => {
    if ( ! isObject(target) ) refuse('`target` must be an object');
    if ( ! target.type ) refuse('`target.type` is required');
    for ( const [field, maxLength] of Object.entries(TARGET_FIELDS) ) {
        const value = target[field] ?? '';
        if ( typeof value !== 'string' || value.length > maxLength || value.includes('\0') ) {
            refuse(`\`target.${field}\` must be a string of at most ${maxLength} characters`);
        }
    }
};

/**
 * One event ready to send, with its size in the request. Checked here because
 * the server refuses the whole batch for one bad event.
 *
 * @param {TeamActivityEvent} value
 * @returns {{ event: TeamActivityEvent, bytes: number }}
 */
export function toActivityEvent (value) {
    const { action, target, details } = value ?? {};
    if ( typeof action !== 'string' || action.length > MAX_ACTION_LENGTH || ! ACTION.test(action) ) {
        refuse(`\`action\` must be lowercase words joined by dots or underscores, at most ${MAX_ACTION_LENGTH} characters`);
    }
    if ( target ) checkTarget(/** @type {Record<string, unknown>} */ (target));
    if ( details ) {
        if ( ! isObject(details) ) refuse('`details` must be an object');
        if ( snapshot(details, 'details').bytes > MAX_DETAILS_BYTES ) {
            refuse(`\`details\` must be at most ${MAX_DETAILS_BYTES} bytes of JSON`);
        }
    }
    const { copy, bytes } = snapshot({
        action,
        ...(target ? { target: { type: target.type, id: target.id, name: target.name } } : {}),
        ...(details ? { details } : {}),
    }, 'event');
    return { event: /** @type {TeamActivityEvent} */ (copy), bytes };
}
