import { iteratePages } from '../../../lib/pagination.js';
import { PuterJSError } from '../../../lib/PuterJSError.js';
import { req } from './req.js';

/**
 * The two list forms every `puter.teams` list method shares: one
 * `{ items, cursor?, total? }` page, or an async iterator of pages under
 * `stream: true`.
 *
 * The `/teams` routes are keyset-only, so `offset` is refused rather than
 * sent and ignored.
 *
 * @param {import('../../../index.js').Puter} puter
 * @param {string} route
 * @param {import('../types.js').TeamListOptions | import('../types.js').TeamStreamOptions} [options]
 * @param {string} [operation]
 * @param {Record<string, unknown>} [extraQuery] Sent with every page request.
 * @returns {Promise<import('../../../lib/types.js').ListPage<unknown>> | AsyncIterableIterator<import('../../../lib/types.js').ListPage<unknown>>}
 */
export function listRoute (puter, route, options, operation, extraQuery = {}) {
    const opts = /** @type {Record<string, unknown>} */ (typeof options === 'object' && options !== null ? options : {});
    const { limit, offset, cursor, includeTotal, stream, search } = opts;

    if ( offset !== undefined ) {
        throw new PuterJSError(
            '`offset` is not supported here; pass `cursor` to resume from a position.',
            'invalid_request',
        );
    }

    const fetchPage = pageParams => req(puter, 'GET', route, {
        query: { ...extraQuery, limit, search, ...pageParams },
        operation,
    });
    const first = {
        cursor: /** @type {string | null} */ (cursor ?? null),
        ...(includeTotal === true ? { includeTotal: true } : {}),
    };

    if ( stream === true ) {
        return iteratePages(fetchPage, first);
    }
    return (async () => toPage(await fetchPage(first)))();
}

/**
 * @param {unknown} result
 * @returns {import('../../../lib/types.js').ListPage<unknown>}
 */
const toPage = result => /** @type {import('../../../lib/types.js').ListPage<unknown>} */ (
    Array.isArray(result) ? { items: result } : (result ?? { items: [] })
);
