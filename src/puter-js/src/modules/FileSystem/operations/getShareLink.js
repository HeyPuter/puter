import { looksLikeUid } from '../utils/getAbsolutePathForApp.js';
import { parseOperationArgs } from './scaffold.js';
import stat from './stat.js';

/** @typedef {import('../types.js').GetShareLinkOptions} GetShareLinkOptions */

/**
 * @typedef {{
 *   (options: GetShareLinkOptions): Promise<string>,
 *   (
 *     item: string,
 *     appName?: string,
 *     success?: (value: string) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<string>,
 * }} GetShareLinkOperation
 */

/**
 * Builds the link that shows a file on Puter, selected in Files:
 * `<origin>/dashboard?file=<uid>`. `item` is a path (relative paths resolve
 * against the app's root directory) or a uid. `appName` has no effect; it
 * keeps its place so the callbacks after it stay where callers pass them.
 *
 * The link grants nothing by itself. Whoever follows it must already be able
 * to reach the file: as its owner, as someone it was shared with, or as
 * anyone once the file is open to anyone with the link.
 *
 * @this {import('../index.js').PuterJSFileSystemModule}
 * @param {...unknown} args
 * @returns {Promise<string>}
 */
const getShareLinkImpl = async function (...args) {
    const options = parseOperationArgs(args, ['item', 'appName']);

    /** @param {{ message: string, code: string }} reason */
    const fail = (reason) => {
        if ( typeof options.error === 'function' ) options.error(reason);
        throw reason;
    };

    const item = typeof options.item === 'string' ? options.item : undefined;
    const uid = options.uid !== undefined
        ? String(options.uid)
        : (looksLikeUid(item) ? item : undefined);
    const path = uid === undefined ? (options.path ?? item) : undefined;
    if ( uid === undefined && (typeof path !== 'string' || path === '') ) {
        return fail({ message: 'getShareLink() needs a path or a uid.', code: 'field_missing' });
    }

    let entry;
    try {
        entry = await stat.call(this, uid !== undefined ? { uid } : { path });
    } catch (e) {
        if ( typeof options.error === 'function' ) options.error(e);
        throw e;
    }
    if ( entry.is_dir ) {
        return fail({
            message: 'getShareLink() needs a file, not a directory.',
            code: 'not_a_file',
        });
    }

    const origin = String(this.puter.defaultGUIOrigin).replace(/\/+$/, '');
    const link = `${origin}/dashboard?file=${encodeURIComponent(entry.uid)}`;
    if ( typeof options.success === 'function' ) options.success(link);
    return link;
};

const getShareLink = /** @type {GetShareLinkOperation} */ (getShareLinkImpl);

export default getShareLink;
