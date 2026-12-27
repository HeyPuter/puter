import getAbsolutePathForApp from '../utils/getAbsolutePathForApp.js';
import forgetCachedFile from '../utils/forgetCachedFile.js';
import mapV2EntryToV1 from '../utils/mapV2EntryToV1.js';
import { defineOperation } from './scaffold.js';

/** @typedef {import('../types.js').RestoreVersionOptions} RestoreVersionOptions */
/** @typedef {import('../types.js').FSItemInfo} FSItemInfo */

/**
 * Makes an old version of a file the current one. The content it replaces
 * stays in the version list. Needs write access to the file.
 *
 * @type {{
 *   (options: RestoreVersionOptions): Promise<FSItemInfo>,
 *   (
 *     path: string,
 *     version: string,
 *     success?: (value: FSItemInfo) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<FSItemInfo>,
 * }}
 */
const restoreVersion = defineOperation({
    positional: ['path', 'version'],
    request (options) {
        if ( ! options.version ) {
            throw { message: '`version` must be provided.', code: 'invalid_request' };
        }
        const target = options.uid !== undefined
            ? { uid: options.uid }
            : { path: getAbsolutePathForApp(options.path) };
        return {
            endpoint: '/fs/versions/restore',
            feature: 'Earlier versions of files',
            body: { ...target, version: options.version },
            transform: (/** @type {Record<string, unknown>} */ response) => {
                // The cached entry still has the replaced size and time.
                // Cached under whatever spelling each caller used.
                forgetCachedFile(/** @type {{ path: string, uid?: string }} */ (response));
                return mapV2EntryToV1(response);
            },
        };
    },
});

export default restoreVersion;
