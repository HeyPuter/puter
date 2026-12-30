import { defineOperation, targetOf } from './scaffold.js';

/** @typedef {import('../types.js').ScanMetadataOptions} ScanMetadataOptions */

/**
 * Queues reading the metadata inside the images already under a folder. Needs
 * write access to it. Resolves before the images are read.
 *
 * @type {{
 *   (options: ScanMetadataOptions): Promise<{ queued: boolean }>,
 *   (
 *     path: string,
 *     success?: (value: { queued: boolean }) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<{ queued: boolean }>,
 * }}
 */
const scanMetadata = defineOperation({
    positional: ['path'],
    request (options) {
        return { endpoint: '/fs/metadata/scan', feature: 'File metadata and tags', body: targetOf(options) };
    },
});

export default scanMetadata;
