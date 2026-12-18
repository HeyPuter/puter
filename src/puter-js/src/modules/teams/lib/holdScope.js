import { PuterJSError } from '../../../lib/PuterJSError.js';
import { checkActivityFilter } from './activityFilter.js';

/** Most refs one call takes. */
export const MAX_HOLD_REFS = 1000;

/**
 * Checks which records a hold or release is for, and returns it as the request
 * body takes it.
 *
 * @param {unknown} scope
 * @returns {{ refs: string[] } | { filter: Record<string, string | number> } | { all: true }}
 */
export function holdBody (scope) {
    if ( scope === null || typeof scope !== 'object' || Array.isArray(scope) ) {
        throw new PuterJSError('`scope` must be { refs }, { filter } or { all: true }', 'invalid_request');
    }
    const { refs, filter, all, ...rest } = /** @type {Record<string, unknown>} */ (scope);
    const unknown = Object.keys(rest);
    if ( unknown.length ) {
        throw new PuterJSError(`\`scope.${unknown[0]}\` is not a known field`, 'invalid_request');
    }
    const given = [refs, filter, all].filter(value => value !== undefined);
    if ( given.length !== 1 ) {
        throw new PuterJSError('`scope` must have one of `refs`, `filter` or `all`', 'invalid_request');
    }
    if ( refs !== undefined ) {
        if (
            ! Array.isArray(refs) ||
            refs.length === 0 ||
            refs.length > MAX_HOLD_REFS ||
            ! refs.every(ref => typeof ref === 'string' && ref !== '')
        ) {
            throw new PuterJSError(`\`scope.refs\` must be 1 to ${MAX_HOLD_REFS} record refs`, 'invalid_request');
        }
        return { refs: [...refs] };
    }
    if ( filter !== undefined ) {
        const checked = checkActivityFilter(filter);
        if ( Object.keys(checked).length === 0 ) {
            throw new PuterJSError('`scope.filter` must have at least one field; use `all: true` for every record', 'invalid_request');
        }
        return { filter: checked };
    }
    if ( all !== true ) {
        throw new PuterJSError('`scope.all` must be true', 'invalid_request');
    }
    return { all: true };
}

/**
 * Calls a hold route once, or follows its cursor until the walk is done,
 * adding up `counts`.
 *
 * @template {{ cursor?: string }} T
 * @param {{
 *     body: Record<string, unknown>,
 *     options?: { cursor?: string | null },
 *     call: (body: Record<string, unknown>) => Promise<T>,
 *     counts: (keyof T)[],
 * }} walk
 * @returns {Promise<T>}
 */
export async function runHoldWalk ({ body, options, call, counts }) {
    const opts = options ?? {};
    if ( Object.prototype.hasOwnProperty.call(opts, 'cursor') ) {
        if ( opts.cursor !== null && (typeof opts.cursor !== 'string' || opts.cursor === '') ) {
            throw new PuterJSError('`cursor` must be a string or null', 'invalid_request');
        }
        if ( 'refs' in body && opts.cursor !== null ) {
            throw new PuterJSError('`cursor` does not apply to `refs`', 'invalid_request');
        }
        return await call(opts.cursor === null ? body : { ...body, cursor: opts.cursor });
    }

    /** @type {Record<string, number>} */
    const totals = Object.fromEntries(counts.map(key => [key, 0]));
    let cursor;
    do {
        const page = await call(cursor === undefined ? body : { ...body, cursor });
        for ( const key of counts ) totals[/** @type {string} */ (key)] += Number(page[key] ?? 0);
        cursor = page.cursor;
    } while ( cursor );
    return /** @type {T} */ (/** @type {unknown} */ (totals));
}
