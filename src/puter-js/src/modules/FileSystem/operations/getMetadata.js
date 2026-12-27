import getAbsolutePathForApp from '../utils/getAbsolutePathForApp.js';
import { defineOperation } from './scaffold.js';

/** @typedef {import('../types.js').GetMetadataOptions} GetMetadataOptions */
/** @typedef {import('../types.js').FileMetadata} FileMetadata */

/**
 * Returns a file's or folder's metadata, and what was read from the file itself.
 *
 * @type {{
 *   (options: GetMetadataOptions): Promise<FileMetadata>,
 *   (
 *     path: string,
 *     success?: (value: FileMetadata) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<FileMetadata>,
 * }}
 */
const getMetadata = defineOperation({
    positional: ['path'],
    request (options) {
        return {
            endpoint: '/fs/metadata/get',
            feature: 'File metadata and tags',
            body: options.uid !== undefined
                ? { uid: options.uid }
                : { path: getAbsolutePathForApp(options.path) },
        };
    },
});

export default getMetadata;
