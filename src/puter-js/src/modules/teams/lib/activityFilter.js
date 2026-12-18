import { PuterJSError } from '../../../lib/PuterJSError.js';

const TEXT_FIELDS = ['category', 'action', 'app', 'username', 'targetId'];
const TIME_FIELDS = ['since', 'until'];

/**
 * Checks a log filter before it is sent, and returns it without the fields
 * left undefined.
 *
 * @param {unknown} filter
 * @returns {Record<string, string | number>}
 */
export function checkActivityFilter (filter) {
    if ( filter === null || typeof filter !== 'object' || Array.isArray(filter) ) {
        throw new PuterJSError('`filter` must be an object', 'invalid_request');
    }
    /** @type {Record<string, string | number>} */
    const out = {};
    for ( const [key, value] of Object.entries(filter) ) {
        if ( value === undefined ) continue;
        if ( TEXT_FIELDS.includes(key) ) {
            if ( typeof value !== 'string' || value === '' ) {
                throw new PuterJSError(`\`filter.${key}\` must be a non-empty string`, 'invalid_request');
            }
        } else if ( TIME_FIELDS.includes(key) ) {
            if ( ! Number.isSafeInteger(value) || value < 0 ) {
                throw new PuterJSError(`\`filter.${key}\` must be a time in epoch milliseconds`, 'invalid_request');
            }
        } else {
            throw new PuterJSError(`\`filter.${key}\` is not a known field`, 'invalid_request');
        }
        out[key] = value;
    }
    return out;
}
