import getAbsolutePathForApp from '../utils/getAbsolutePathForApp.js';
import { defineOperation } from './scaffold.js';

/** @typedef {import('../types.js').ListVersionsOptions} ListVersionsOptions */
/** @typedef {import('../types.js').VersionPage} VersionPage */

/**
 * Lists a file's versions, newest first, one page at a time. Needs write
 * access to the file.
 *
 * @type {{
 *   (options: ListVersionsOptions): Promise<VersionPage>,
 *   (
 *     path: string,
 *     options?: ListVersionsOptions,
 *     success?: (value: VersionPage) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<VersionPage>,
 * }}
 */
const listVersions = defineOperation({
    positional: ['path'],
    request (options) {
        /** @type {Record<string, unknown>} */
        const body = options.uid !== undefined
            ? { uid: options.uid }
            : { path: getAbsolutePathForApp(options.path) };
        if ( options.limit !== undefined ) body.limit = options.limit;
        if ( options.cursor ) body.cursor = options.cursor;
        return { endpoint: '/fs/versions', feature: 'Earlier versions of files', body };
    },
});

export default listVersions;
