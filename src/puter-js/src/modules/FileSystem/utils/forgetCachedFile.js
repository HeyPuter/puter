import path from 'path-browserify';

/**
 * Drops what the SDK cache holds for one file: its entry and its folder's
 * listing, under its path and under any other path it's still cached at,
 * since a rename arrives as an update naming only the new path.
 *
 * @param {{ path: string, uid?: string }} file
 */
const forgetCachedFile = (file) => {
    const cache = puter._cache;
    const forget = (filePath) => {
        cache.del(puter.fsCacheKey('item', filePath));
        cache.del(puter.fsCacheKey('readdir', path.dirname(filePath)));
    };
    forget(file.path);
    if ( ! file.uid ) return;
    const itemPrefix = puter.fsCacheKey('item', '');
    const listingPrefix = puter.fsCacheKey('readdir', '');
    for ( const key of cache.keys('*') ) {
        if ( key.startsWith(itemPrefix) ) {
            if ( cache.get(key)?.uid === file.uid ) forget(key.slice(itemPrefix.length));
        } else if ( key.startsWith(listingPrefix) ) {
            const listing = cache.get(key);
            if ( Array.isArray(listing) && listing.some((entry) => entry?.uid === file.uid) ) {
                cache.del(key);
            }
        }
    }
};

export default forgetCachedFile;
