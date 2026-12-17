import path from 'path-browserify';
import { io } from 'socket.io-client';
import { PuterModule } from '../../lib/PuterModule.js';
import { socketAutoUnref, socketTransportOptions } from '../../lib/socketOptions.js';
import * as utils from '../../lib/utils.js';
import { RECEIPT_EVENT } from '../notifications/lib/receipts.js';

// Constants
//
// The last valid time of the local cache.
const LAST_VALID_TS = 'last_valid_ts';

// Backoff for reopening the socket after the server closes it: doubling,
// capped, and back to the first delay once a connection has stayed up.
const SOCKET_RECONNECT_FIRST_DELAY_MS = 1000;
const SOCKET_RECONNECT_MAX_DELAY_MS = 60_000;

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

// Operations
import FSItem from '../FSItem.js';
import copy from './operations/copy.js';
import deleteFSEntry from './operations/deleteFSEntry.js';
import getReadURL from './operations/getReadUrl.js';
import getShareLink from './operations/getShareLink.js';
import getShares from './operations/getShares.js';
import listShared from './operations/listShared.js';
import listSharedByMe from './operations/listSharedByMe.js';
import mkdir from './operations/mkdir.js';
import move from './operations/move.js';
import read from './operations/read.js';
import readdir from './operations/readdir.js';
import readdirSubdomains from './operations/readdirSubdomains.js';
import rename from './operations/rename.js';
import revokeReadURL from './operations/revokeReadUrl.js';
import share from './operations/share.js';
import sign from './operations/sign.js';
import space from './operations/space.js';
import stat from './operations/stat.js';
import unshare from './operations/unshare.js';
import upload from './operations/upload/index.js';
import write from './operations/write.js';

/**
 * The Cloud Storage API. Lets you store and manage files and directories in
 * the cloud.
 *
 * Operation implementations live under `operations/` as `this`-context
 * functions whose JSDoc (including the per-form `@overload` declarations) is
 * the source of truth for the public signatures — `types/` is generated from
 * it, never edited by hand.
 */
export class PuterJSFileSystemModule extends PuterModule {

    space = space;
    mkdir = mkdir;
    copy = copy;
    rename = rename;
    upload = upload;
    read = read;
    // Why is this called deleteFSEntry instead of just delete? because delete is
    // a reserved keyword in javascript.
    delete = deleteFSEntry;
    move = move;
    write = write;
    sign = sign;
    getReadURL = getReadURL;
    revokeReadURL = revokeReadURL;
    readdir = readdir;
    readdirSubdomains = readdirSubdomains;
    stat = stat;

    // Sharing
    share = share;
    unshare = unshare;
    listShared = listShared;
    listSharedByMe = listSharedByMe;
    getShares = getShares;
    getShareLink = getShareLink;

    FSItem = FSItem;

    /**
     * Connects the socket used for cache invalidation and upload progress.
     * Unlike the request-based modules, the socket carries the token from the
     * moment it connects, so it has to be rebuilt whenever auth state changes.
     *
     * @param {import('../../index.js').Puter} puter
     */
    constructor (puter) {
        super(puter);
        this.cacheUpdateTimer = null;
        if (this.wantsSocket()) {
            this.initializeSocket();
        }
        puter.onAuthStateChanged(() => this.onAuthStateChanged());
    }

    /**
     * Initializes the socket connection to the server using the current API origin.
     * If a socket connection already exists, it disconnects it before creating a new one.
     * Sets up various event listeners on the socket to handle different socket events like
     * connect, disconnect, reconnect, reconnect_attempt, reconnect_error, reconnect_failed, and error.
     *
     * @memberof FileSystem
     * @returns {void}
     */
    initializeSocket () {
        if ( this.socket ) {
            this.socket.disconnect();
        }

        this.socket = null;
        if (!this.authToken) return;
        this.socketToken_ = this.authToken;
        this.socketOrigin_ = this.APIOrigin;
        this.socket = io(this.APIOrigin, {
            auth: {
                auth_token: this.authToken,
                acks: [RECEIPT_EVENT],
            },
            ...socketTransportOptions(this.puter),
            withCredentials: true,
        });

        this.bindSocketEvents();
    }

    shouldUseSocketAutoUnref () {
        return socketAutoUnref(this.puter);
    }

    /**
     * Whether this client opens the socket: not when it opted out (see
     * `puter.socketEnabled`), nor in Node when the socket can't be unref'd
     * and would keep the process alive.
     *
     * @internal
     * @returns {boolean}
     */
    wantsSocket () {
        return this.puter.socketEnabled &&
            (this.puter.env !== 'nodejs' || this.shouldUseSocketAutoUnref());
    }

    bindSocketEvents () {
        const socket = this.socket;
        let connectedAt = 0;
        let reconnectDelay = SOCKET_RECONNECT_FIRST_DELAY_MS;

        const reopenLater = () => {
            const timer = setTimeout(() => {
                if ( this.socket !== socket || socket.connected || !this.authToken ) return;
                this.socketToken_ = this.authToken;
                socket.auth = { ...socket.auth, auth_token: this.authToken };
                socket.connect();
            }, reconnectDelay);
            if ( this.shouldUseSocketAutoUnref() ) timer.unref?.();
            reconnectDelay = Math.min(reconnectDelay * 2, SOCKET_RECONNECT_MAX_DELAY_MS);
        };

        // The server couldn't check the token, which socket.io doesn't retry.
        this.socket.on('connect_error', (error) => {
            if ( error?.data?.code === 'socket_auth_unavailable' ) reopenLater();
        });

        this.socket.on(RECEIPT_EVENT, (data, ack) => {
            this.puter.notifications?._answerReceipt(data, ack);
        });

        this.socket.on('item.renamed', (item) => {
            puter._cache.flushall();
        });

        this.socket.on('item.removed', (item) => {
            // check original_client_socket_id and if it matches this.socket.id, don't invalidate cache
            puter._cache.flushall();
        });

        this.socket.on('item.added', (item) => {
            // remove readdir cache for parent
            puter._cache.del(puter.fsCacheKey('readdir', path.dirname(item.path)));
            // remove item cache for parent directory
            puter._cache.del(puter.fsCacheKey('item', path.dirname(item.path)));
        });

        this.socket.on('item.updated', (item) => {
            // A directory's change reaches what's cached under it.
            if ( item?.is_dir !== false || !item.path ) {
                puter._cache.flushall();
                return;
            }
            forgetCachedFile(item);
        });

        this.socket.on('item.moved', (item) => {
            puter._cache.flushall();
        });

        this.socket.on('connect', () => {
            connectedAt = Date.now();
            if ( puter.debugMode )
            {
                console.log('FileSystem Socket: Connected', this.socket.id);
            }
        });

        this.socket.on('disconnect', (reason) => {
            if ( puter.debugMode )
            {
                console.log('FileSystem Socket: Disconnected');
            }
            // socket.io reopens the socket by itself after a transport drop
            // but not after the server closes it, as it does when a session on
            // the account is revoked. The handshake checks the token again.
            if ( reason !== 'io server disconnect' ) return;
            if ( Date.now() - connectedAt > SOCKET_RECONNECT_MAX_DELAY_MS ) {
                reconnectDelay = SOCKET_RECONNECT_FIRST_DELAY_MS;
            }
            reopenLater();
        });

        this.socket.on('reconnect', (attempt) => {
            if ( puter.debugMode )
            {
                console.log('FileSystem Socket: Reconnected', this.socket.id);
            }
        });

        this.socket.on('reconnect_attempt', (attempt) => {
            if ( puter.debugMode )
            {
                console.log('FileSystem Socket: Reconnection Attemps', attempt);
            }
        });

        this.socket.on('reconnect_error', (error) => {
            if ( puter.debugMode )
            {
                console.log('FileSystem Socket: Reconnection Error', error);
            }
        });

        this.socket.on('reconnect_failed', () => {
            if ( puter.debugMode )
            {
                console.log('FileSystem Socket: Reconnection Failed');
            }
        });

        this.socket.on('error', (error) => {
            if ( puter.debugMode )
            {
                console.error('FileSystem Socket Error:', error);
            }
        });
    }

    /**
     * Reconnects the socket against the current token and API origin. Called
     * by the SDK whenever either changes.
     *
     * @memberof [FileSystem]
     * @returns {void}
     */
    onAuthStateChanged () {
        // Check cache timestamp and purge if needed (only in GUI environment)
        if ( this.puter.env === 'gui' ) {
            this.checkCacheAndPurge();
            // Start background task to update LAST_VALID_TS every 1 second
            this.startCacheUpdateTimer();
        }

        if ( this.wantsSocket() ) {
            if (this.socket?.active &&
                this.socketToken_ === this.authToken &&
                this.socketOrigin_ === this.APIOrigin) return;
            this.initializeSocket();
        }
    }

    /**
     * The cache-related actions after local and remote updates.
     *
     * @memberof PuterJSFileSystemModule
     * @returns {void}
     */
    invalidateCache () {
        // Action: Update last valid time
        // Set to 0, which means the cache is not up to date.
        localStorage.setItem(LAST_VALID_TS, '0');
        puter._cache.flushall();
    }

    /**
     * Calls the cache API to get the last change timestamp from the server.
     *
     * @memberof PuterJSFileSystemModule
     * @returns {Promise<number>} The timestamp from the server
     */
    async getCacheTimestamp () {
        return new Promise((resolve, reject) => {
            const xhr = utils.initXhr('/cache/last-change-timestamp', this.APIOrigin, this.authToken, 'get', 'application/json');

            // set up event handlers for load and error events
            utils.setupXhrEventHandlers(xhr, undefined, undefined, async (result) => {
                try {
                    const response = typeof result === 'string' ? JSON.parse(result) : result;
                    resolve(response.timestamp || Date.now());
                } catch (e) {
                    reject(new Error('Failed to parse response'));
                }
            }, reject);

            xhr.send();
        });
    }

    /**
     * Checks cache timestamp and purges cache if needed.
     * Only runs in GUI environment.
     *
     * @memberof PuterJSFileSystemModule
     * @returns {void}
     */
    async checkCacheAndPurge () {
        try {
            const serverTimestamp = await this.getCacheTimestamp();
            const localValidTs = parseInt(localStorage.getItem(LAST_VALID_TS)) || 0;

            if ( serverTimestamp - localValidTs > 2000 ) {
                // Server has newer data, purge local cache
                puter._cache.flushall();
                localStorage.setItem(LAST_VALID_TS, '0');
            }
        } catch ( error ) {
            // If we can't get the server timestamp, silently fail
            // This ensures the socket initialization doesn't break
            console.error('Error checking cache timestamp:', error);
        }
    }

    /**
     * Starts the background task to update LAST_VALID_TS every 1 second.
     * Only runs in GUI environment.
     *
     * @memberof PuterJSFileSystemModule
     * @returns {void}
     */
    startCacheUpdateTimer () {
        if ( this.puter.env !== 'gui' ) {
            return;
        }

        // The auth token is set more than once over a session, and each call
        // lands here; without clearing first, every call would leave another
        // interval running.
        this.stopCacheUpdateTimer();

        this.cacheUpdateTimer = setInterval(() => {
            localStorage.setItem(LAST_VALID_TS, Date.now().toString());
        }, 1000);
    }

    /**
     * Stops the background cache update timer.
     *
     * @memberof PuterJSFileSystemModule
     * @returns {void}
     */
    stopCacheUpdateTimer () {
        if ( this.cacheUpdateTimer ) {
            clearInterval(this.cacheUpdateTimer);
            this.cacheUpdateTimer = null;
        }
    }
}

/**
 * The public face of the module: derived from the class, with the internal
 * `puter` handle, the socket plumbing, and the legacy `authToken` accessor
 * omitted.
 *
 * @typedef {import('../../lib/types.js').OmitMembers<
 *     typeof PuterJSFileSystemModule,
 *     'puter' | 'authToken'
 *     | 'socket' | 'cacheUpdateTimer'
 *     | 'initializeSocket' | 'shouldUseSocketAutoUnref' | 'bindSocketEvents'
 *     | 'onAuthStateChanged' | 'invalidateCache'
 *     | 'startCacheUpdateTimer' | 'stopCacheUpdateTimer'
 * >} FSConstructor
 */

export const FS = /** @type {FSConstructor} */ (PuterJSFileSystemModule);
