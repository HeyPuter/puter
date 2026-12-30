import getAbsolutePathForApp from '../utils/getAbsolutePathForApp.js';
import { defineOperation, firstDefined } from './scaffold.js';

/** @typedef {import('../types.js').MetadataChanges} MetadataChanges */
/** @typedef {import('../types.js').SetMetadataOptions} SetMetadataOptions */
/** @typedef {import('../types.js').SetMetadataOneOptions} SetMetadataOneOptions */
/** @typedef {import('../types.js').SetMetadataManyOptions} SetMetadataManyOptions */
/** @typedef {import('../types.js').SetMetadataResult} SetMetadataResult */
/** @typedef {import('../types.js').SetMetadataItem} SetMetadataItem */

/**
 * Sets metadata fields on one file or on several (up to 500). Relative paths
 * resolve against the app's root directory. Fields that aren't named in
 * `changes` are left alone, and `null` clears a field.
 *
 * Given one item, resolves with its result and rejects if it failed. Given an
 * array, resolves with one result per item, and a failed item carries `error`.
 *
 * @type {{
 *   (options: SetMetadataManyOptions): Promise<SetMetadataItem[]>,
 *   (options: SetMetadataOneOptions): Promise<SetMetadataResult>,
 *   (options: SetMetadataOptions): Promise<SetMetadataResult | SetMetadataItem[]>,
 *   (
 *     path: string,
 *     changes: MetadataChanges,
 *     success?: (value: SetMetadataResult) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<SetMetadataResult>,
 *   (
 *     paths: string[],
 *     changes: MetadataChanges,
 *     success?: (value: SetMetadataItem[]) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<SetMetadataItem[]>,
 * }}
 */
const setMetadata = defineOperation({
    // `changes` stays one value, so a field name can't be read as an option.
    positional: ['path', 'changes'],
    request (options) {
        const { changes } = options;
        if ( typeof changes !== 'object' || changes === null || Array.isArray(changes) ) {
            throw { message: '`changes` must be an object of field names and values.', code: 'invalid_request' };
        }

        // `paths(array)` arrives as the first positional argument.
        const uids = firstDefined(options, 'uids', 'uid');
        const target = uids ?? firstDefined(options, 'paths', 'path');
        if ( target === undefined || target === null || target === '' ) {
            throw { message: 'Either path or uid must be provided.', code: 'NO_PATH_OR_UID' };
        }
        const isList = Array.isArray(target);
        const list = (isList ? target : [target]).map(String);

        return {
            endpoint: '/fs/metadata/set',
            feature: 'File metadata and tags',
            body: {
                ...(uids === undefined
                    ? { paths: list.map((p) => getAbsolutePathForApp(p)) }
                    : { uids: list }),
                changes,
            },
            transform: (/** @type {{ items?: SetMetadataItem[] }} */ response) => {
                const items = response.items ?? [];
                if ( isList ) return items;
                const item = items[0];
                if ( item && 'error' in item ) {
                    throw { message: item.error.message, code: item.error.code };
                }
                return item;
            },
        };
    },
});

export default setMetadata;
