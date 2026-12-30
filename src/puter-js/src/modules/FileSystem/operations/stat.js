import { dedupe } from '../../../lib/networkUtils.js';
import getAbsolutePathForApp from '../utils/getAbsolutePathForApp.js';
import { fsRequest, parseOperationArgs } from './scaffold.js';
import { toShare } from './shareUtil.js';

/** @typedef {import('../types.js').StatOptions} StatOptions */
/** @typedef {import('../types.js').FSItemRead} FSItemRead */
/** @typedef {import('../types.js').FSItemWithShares} FSItemWithShares */

/**
 * @typedef {{
 *   (options: StatOptions & { returnShares: true }): Promise<FSItemWithShares>,
 *   (options: StatOptions): Promise<FSItemRead>,
 *   (
 *     path: string,
 *     options: StatOptions & { returnShares: true },
 *     success?: (value: FSItemWithShares) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<FSItemWithShares>,
 *   (
 *     path: string,
 *     options?: StatOptions,
 *     success?: (value: FSItemRead) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<FSItemRead>,
 *   (
 *     path: string,
 *     success: (value: FSItemRead) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<FSItemRead>,
 * }} StatOperation
 */

// Results larger than this are served but never cached.
const MAX_CACHE_SIZE = 20 * 1024 * 1024;

/**
 * Returns information about a file or directory, addressed by `path`
 * (relative paths resolve against the app's root directory) or by `uid`.
 *
 * With `consistency: 'eventual'` a cached entry may be returned instead of
 * hitting the backend; the default `'strong'` always revalidates.
 *
 * @this {import('../index.js').PuterJSFileSystemModule}
 * @param {...unknown} args
 * @returns {Promise<FSItemRead>}
 */
const statImpl = async function (...args) {
    const options = parseOperationArgs(args, ['path']);

    // consistency levels
    if ( ! options.consistency ) {
        options.consistency = 'strong';
    }

    // Only path-addressed entries are cached: path-based invalidation (socket
    // events, share changes) can't reach an entry keyed by uid.
    let cacheKey;
    if ( options.uid === undefined && options.path ) {
        cacheKey = puter.fsCacheKey('item', options.path);
    }

    if ( cacheKey && options.consistency === 'eventual' && !options.returnSubdomains && !options.returnPermissions && !options.returnVersions && !options.returnSize && !options.returnShares && !options.customMetadata ) {
        const cachedResult = await puter._cache.get(cacheKey);
        if ( cachedResult ) {
            return cachedResult;
        }
    }

    // Same parameters share one call; origin and token keep identities apart.
    const deduplicationKey = 'fs:stat:' + JSON.stringify({
        apiOrigin: this.APIOrigin,
        authToken: this.authToken,
        path: options.path,
        uid: options.uid,
        returnSubdomains: options.returnSubdomains || options.returnWorkers,
        returnPermissions: options.returnPermissions,
        returnVersions: options.returnVersions,
        returnSize: options.returnSize,
        returnShares: options.returnShares,
        customMetadata: options.customMetadata,
        consistency: options.consistency,
    });

    const send = (callbacks) => {
        const body = {};
        if ( options.uid !== undefined ) {
            body.uid = options.uid;
        } else if ( options.path !== undefined ) {
            body.path = getAbsolutePathForApp(options.path);
        }

        body.return_subdomains = options.returnSubdomains || options.returnWorkers;
        body.return_permissions = options.returnPermissions;
        body.return_versions = options.returnVersions;
        body.return_size = options.returnSize;
        body.return_shares = options.returnShares;
        body.auth_token = this.authToken;

        return fsRequest.call(this, {
            endpoint: '/stat',
            // The token travels in the payload rather than the auth header.
            authHeader: false,
            body,
            ...callbacks,
            transform: (result) => {
                if ( Array.isArray(result?.shares) ) {
                    result.shares = result.shares.map(toShare);
                }
                // Not cached — a later plain stat must not serve share data.
                if ( cacheKey && ! options.returnShares && JSON.stringify(result).length <= MAX_CACHE_SIZE ) {
                    puter._cache.set(cacheKey, result);
                }
                return result;
            },
        });
    };

    // Callers sharing a request only run the first one's callbacks.
    if ( ! options.customMetadata ) {
        return await dedupe(deduplicationKey, () =>
            send({ success: options.success, error: options.error }));
    }

    // Only `/fs/stat` returns metadata, and its item shape differs from
    // `/stat`'s, so the field is taken from it and added to the usual one.
    const shared = dedupe(deduplicationKey, async () => {
        const target = options.uid !== undefined
            ? { uid: options.uid }
            : { path: getAbsolutePathForApp(options.path) };
        const statV2 = (selector) => fsRequest.call(this, {
            endpoint: '/fs/stat',
            body: { ...selector, customMetadata: true },
        });
        let [item, v2] = await Promise.all([send({}), statV2(target)]);
        // Another file can take the path between the two requests.
        if ( v2.uid !== item.uid ) v2 = await statV2({ uid: item.uid });
        return v2.customMetadata === undefined
            ? item
            : { ...item, customMetadata: v2.customMetadata };
    });

    // Each caller's own callbacks, ending as `fsRequest` ends when one throws:
    // a throwing `success` goes to `error` and rejects, and a throwing `error`
    // leaves the call unsettled.
    return await new Promise((resolve, reject) => {
        shared.then(
            (result) => {
                try {
                    if ( typeof options.success === 'function' ) options.success(result);
                    resolve(result);
                } catch (e) {
                    if ( typeof options.error === 'function' ) options.error(e);
                    reject(e);
                }
            },
            (e) => {
                if ( typeof options.error === 'function' ) options.error(e);
                reject(e);
            },
        );
    });
};

const stat = /** @type {StatOperation} */ (statImpl);

export default stat;
