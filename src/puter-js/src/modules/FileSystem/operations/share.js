import { promptIfUpgradeRequired } from '../../../lib/upgradePrompt.js';
import { uuidv4 } from '../../../lib/utils.js';
import getAbsolutePathForApp from '../utils/getAbsolutePathForApp.js';
import { defineOperation, firstDefined, fsRequest } from './scaffold.js';
import { invalidateShareCache, toShare, toShareItems, toShareRecipients } from './shareUtil.js';

// Why sharing with anyone with the link needs a plan, for the upgrade prompt.
const LINK_SHARE_SUBSCRIPTION_MESSAGE =
    'Sharing with anyone who has the link requires a subscription.';

/**
 * Each file system module's check of the API origin it last asked.
 *
 * @type {WeakMap<object, { origin: string, check: Promise<void> }>}
 */
const noAccountLinkChecks = new WeakMap();

/** Shaped like a real link's token, which gives it a rate limit of its own. */
const unknownLinkToken = () => `${uuidv4()}.${`${uuidv4()}${uuidv4()}`.slice(0, 43)}`;

// What only a link with `mode: 'upload'` takes. The server says so to others.
const UPLOAD_OPTIONS = /** @type {const} */ (['title', 'maxFileSize', 'maxFiles', 'maxTotalSize']);

const noAccountUnsupported = () => ({
    message: 'Links that work without an account are not available on this server.',
    code: 'not_enabled',
});

/**
 * Rejects unless the server knows links that need no account: the route that
 * opens them answers an unknown one with `link_not_found`.
 *
 * @this {import('../index.js').PuterJSFileSystemModule}
 */
async function checkNoAccountLinks () {
    try {
        await fsRequest.call(this, {
            endpoint: `/share/public/${unknownLinkToken()}`,
            method: 'get',
            authHeader: false,
        });
    } catch (e) {
        const code = /** @type {{ code?: string }} */ (e)?.code;
        if ( code === 'link_not_found' ) return;
        if ( code !== 'not_found' ) throw e;
    }
    throw noAccountUnsupported();
}

/**
 * Runs that check before the first such share, once. A server that doesn't know
 * these links would ignore `requireAccount` and make one that needs an account.
 *
 * @this {import('../index.js').PuterJSFileSystemModule}
 */
async function assertNoAccountLinks () {
    const origin = this.APIOrigin;
    let asked = noAccountLinkChecks.get(this);
    if ( asked?.origin !== origin ) {
        asked = { origin, check: checkNoAccountLinks.call(this) };
        noAccountLinkChecks.set(this, asked);
    }
    try {
        await asked.check;
    } catch (e) {
        if ( noAccountLinkChecks.get(this) === asked ) noAccountLinkChecks.delete(this);
        throw e;
    }
}

/**
 * Takes back the links this call just made, then rejects. A link that was there
 * before is left in place.
 *
 * @this {import('../index.js').PuterJSFileSystemModule}
 * @param {Record<string, unknown>[]} rows
 * @returns {Promise<never>}
 */
async function withdraw (rows) {
    const made = rows.filter((r) => r.is_new && r.path).map((r) => ({ path: String(r.path) }));
    if ( made.length > 0 ) {
        await fsRequest.call(this, {
            endpoint: '/share/revoke',
            body: { recipients: [{ anyone: true }], items: made },
        });
    }
    throw noAccountUnsupported();
}

/** @typedef {import('../types.js').ShareOptions} ShareOptions */
/** @typedef {import('../types.js').ShareMode} ShareMode */
/** @typedef {import('../types.js').ShareRecipient} ShareRecipient */
/** @typedef {import('../types.js').Share} Share */

/**
 * Gives another Puter user access to a file or directory. Relative paths
 * resolve against the app's root directory. `{ anyone: true }` opens the item
 * to anyone with the link instead: every signed-in account that names it, or
 * with `requireAccount: false`, anyone at all, read-only. With `mode: 'upload'`
 * that last link adds files to a directory and shows nothing in it.
 *
 * Resolves with one {@link Share} per recipient/item pair that succeeded. A
 * pair that fails — an unknown recipient, say — does not fail the others; its
 * error is reported on the rejected pair only when every pair failed.
 *
 * @type {{
 *   (options: ShareOptions): Promise<Share[]>,
 *   (
 *     path: string,
 *     recipient: ShareRecipient | ShareRecipient[],
 *     mode: ShareMode | undefined,
 *     options: ShareOptions,
 *   ): Promise<Share[]>,
 *   (
 *     path: string,
 *     recipient: ShareRecipient | ShareRecipient[],
 *     mode?: ShareMode,
 *     success?: (value: Share[]) => void,
 *     error?: (reason: unknown) => void,
 *   ): Promise<Share[]>,
 * }}
 */
const share = defineOperation({
    positional: ['path', 'recipient', 'mode'],
    async request (options) {
        const recipients = toShareRecipients(
            firstDefined(options, 'recipient', 'recipients'),
        );
        const items = toShareItems(options, (path) => getAbsolutePathForApp(path));
        const noAccount = recipients.some((r) => r.anyone && r.requireAccount === false);
        // A server ignoring these would report success for a link that never
        // expires, or keeps its old address.
        if ( ! noAccount && ((options.expiresAt ?? null) !== null || options.rotate) ) {
            throw { message: '`expiresAt` and `rotate` only apply to a link with `requireAccount: false`.', code: 'bad_request' };
        }
        const uploadOptions = UPLOAD_OPTIONS.filter((name) => options[name] !== undefined);
        if ( noAccount ) await assertNoAccountLinks.call(this);

        return {
            endpoint: '/share',
            body: {
                recipients,
                items,
                mode: options.mode ?? 'read',
                ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
                ...(options.rotate === undefined ? {} : { rotate: options.rotate }),
                ...Object.fromEntries(uploadOptions.map((name) => [name, options[name]])),
            },
            transform: (/** @type {{ status: string, results: Record<string, unknown>[] }} */ response) => {
                const results = response.results ?? [];
                const ok = results.filter(
                    (r) => r.status === 'success' || r.status === 'pending',
                );
                if ( ok.length === 0 && results.length > 0 ) {
                    const first = results[0];
                    const error = {
                        message: String(first.message ?? 'Share failed'),
                        code: String(first.code ?? 'share_failed'),
                    };
                    // A plan gate refuses one pair, not the request, so it
                    // arrives as a 200 and the request path's prompt never
                    // sees it.
                    promptIfUpgradeRequired(error, {
                        method: 'puter.fs.share',
                        subscriptionMessage: LINK_SHARE_SUBSCRIPTION_MESSAGE,
                    });
                    throw error;
                }
                invalidateShareCache(items);
                // Backstop for a server that took it for a link needing an account.
                const downgraded = noAccount
                    ? ok.filter((r) => r.anyone === true && r.requireAccount !== false)
                    : [];
                if ( downgraded.length > 0 ) return withdraw.call(this, downgraded);
                return ok.map(toShare);
            },
        };
    },
});

export default share;
