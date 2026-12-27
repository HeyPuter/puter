import getAbsolutePathForApp from '../utils/getAbsolutePathForApp.js';
import { defineOperation } from './scaffold.js';

/** @typedef {import('../types.js').SearchCountsOptions} SearchCountsOptions */
/** @typedef {import('../types.js').SearchCounts} SearchCounts */

/**
 * Counts what a `search()` with the same `query`, `path` and `where` finds: the
 * total, and the values of the fields worth filtering by. Call it beside
 * `search()`, so results don't wait for the counts. With `fieldPrefix` or
 * `valuePrefix` it gives the names or values in use that start with some text,
 * to suggest while someone types.
 *
 * @type {{
 *   (options: SearchCountsOptions): Promise<SearchCounts>,
 *   (
 *     query: string,
 *     options?: SearchCountsOptions,
 *     success?: (value: SearchCounts) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<SearchCounts>,
 *   (
 *     query: string,
 *     success: (value: SearchCounts) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<SearchCounts>,
 * }}
 */
const searchCounts = defineOperation({
    positional: ['query'],
    request (options) {
        /** @type {Record<string, unknown>} */
        const body = { query: options.query ?? '' };
        if ( options.path ) body.path = getAbsolutePathForApp(options.path);
        if ( options.where !== undefined ) body.where = options.where;
        if ( options.fields !== undefined ) body.fields = options.fields;
        if ( options.fieldPrefix !== undefined ) body.fieldPrefix = options.fieldPrefix;
        if ( options.valuePrefix !== undefined ) body.valuePrefix = options.valuePrefix;
        return { endpoint: '/fs/search/counts', feature: 'Search counts', body };
    },
});

export default searchCounts;
