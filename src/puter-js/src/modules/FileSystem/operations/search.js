import getAbsolutePathForApp from '../utils/getAbsolutePathForApp.js';
import mapV2EntryToV1 from '../utils/mapV2EntryToV1.js';
import { fsRequest, parseOperationArgs } from './scaffold.js';

/** @typedef {import('../types.js').SearchOptions} SearchOptions */
/** @typedef {import('../types.js').SearchPage} SearchPage */

const BODY_OPTIONS = [
    'where', 'sortBy', 'sortOrder', 'limit', 'includeTotal', 'customMetadata',
];

/**
 * Searches files and folders by name and metadata, one page at a time. A page
 * can hold fewer than `limit` items while `cursor` is still returned.
 *
 * An app that leaves out `path` gets a name search, as does everyone while file
 * search is off. It needs a `query`, takes `limit` (default 200) and has one
 * page. With other options it rejects with `not_enabled`, or with `bad_request`
 * without a `query`.
 *
 * @type {{
 *   (options: SearchOptions): Promise<SearchPage>,
 *   (
 *     query: string,
 *     options?: SearchOptions,
 *     success?: (value: SearchPage) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<SearchPage>,
 *   (
 *     query: string,
 *     success: (value: SearchPage) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<SearchPage>,
 * }}
 */
const search = /** @type {any} */ (async function (/** @type {unknown[]} */ ...args) {
    const options = parseOperationArgs(args, ['query']);
    const query = options.query ?? '';
    const path = options.path ? getAbsolutePathForApp(options.path) : undefined;

    /** @type {Record<string, unknown>} */
    const body = {
        query,
        // Always sent, so the response is the page envelope.
        cursor: options.cursor ?? null,
    };
    if ( path ) body.path = path;
    for ( const name of BODY_OPTIONS ) {
        if ( options[name] !== undefined ) body[name] = options[name];
    }

    // Whether the answer depends on something a name search would ignore.
    const filtered = Boolean(
        path || options.cursor || options.where || options.sortBy || options.sortOrder ||
        options.includeTotal || options.customMetadata,
    );
    const unsupported = () => ({
        message: 'Only a name search is available here, so `query` and `limit` are the only options. ' +
            'An app has to pass `path` to use the others.',
        code: 'not_enabled',
    });

    const request = async () => {
        let response;
        try {
            response = await fsRequest.call(this, { endpoint: '/fs/search', body });
        } catch (e) {
            if ( /** @type {{ code?: string }} */ (e)?.code !== 'not_enabled' || filtered ) throw e;
            // Sending none of the newer parameters asks for the name search.
            const { cursor: _cursor, ...rest } = body;
            const plain = { query: rest.query, ...(rest.limit === undefined ? {} : { limit: rest.limit }) };
            response = await fsRequest.call(this, { endpoint: '/fs/search', body: plain });
        }
        // A bare array is the answer of a name search.
        if ( Array.isArray(response) && filtered ) throw unsupported();
        const page = Array.isArray(response)
            ? { items: response }
            : /** @type {Record<string, unknown> & { items?: Record<string, unknown>[] }} */ (response);
        return { ...page, items: (page.items ?? []).map(mapV2EntryToV1) };
    };

    try {
        const page = await request();
        if ( typeof options.success === 'function' ) options.success(page);
        return page;
    } catch (e) {
        if ( typeof options.error === 'function' ) options.error(e);
        throw e;
    }
});

export default search;
