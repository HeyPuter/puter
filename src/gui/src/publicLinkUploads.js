/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

const FILES_AT_ONCE = 3;
const PARTS_AT_ONCE = 2;
/** Times one file is started before it fails. */
const STARTS = 3;
/** Times an upload may still be being finished before its file fails. */
const CONFLICTS = 4;
/** A request with no byte moving for this long is taken for dead. */
const STALL_MS = 60_000;
/** A file's next upload waits this long at most for its last one to end. */
const ENDING_MS = 5000;
/** Between tries of a request whose failure may pass. */
const WAITS_MS = [1000, 2000, 4000, 8000, 15_000, 30_000, 30_000, 30_000];

/** Answers about the file or the link, and those that finishing may end with. */
const REASONS = {
    link_not_found: 'ended',
    upload_link_full: 'full',
    file_too_large: 'tooLarge',
    too_many_requests: 'busy',
    // An earlier request to finish may have put the file in the folder.
    not_found: 'unconfirmed',
    conflict: 'unconfirmed',
};

/** `status` is missing when no answer came at all. */
const mayPass = ({ status, reason }) =>
    ! reason && (! status || status === 408 || status === 429 || status >= 500);

/** Waits, but not once the connection or the visitor is back. */
const pause = (ms, signal) => new Promise(resolve => {
    const sources = [[window, 'online'], [document, 'visibilitychange'], [signal, 'abort']];
    const done = (event) => {
        if ( event?.type === 'visibilitychange' && document.hidden ) return;
        clearTimeout(timer);
        for ( const [source, type] of sources ) source.removeEventListener(type, done);
        resolve();
    };
    const timer = setTimeout(done, ms * (0.5 + Math.random() / 2));
    for ( const [source, type] of sources ) source.addEventListener(type, done);
});

const atMost = (ms, promise) => Promise.race([promise, new Promise(resolve => setTimeout(resolve, ms))]);

/** Sends one part, and resolves to the ETag that finishing takes. */
const put = (url, body, signal, onprogress) => new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    let timer;
    const alive = () => {
        clearTimeout(timer);
        timer = setTimeout(abort, STALL_MS);
    };
    xhr.upload.onprogress = ({ loaded }) => {
        alive();
        onprogress(loaded);
    };
    xhr.onloadend = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        const etag = xhr.status === 200 && xhr.getResponseHeader('ETag');
        if ( etag ) return resolve(etag);
        reject(Object.assign(new Error(`Part not stored: ${xhr.status}`), { status: xhr.status }));
    };
    signal.addEventListener('abort', abort);
    xhr.open('PUT', url);
    xhr.send(body);
    alive();
});

/** A file that was moved or changed fails like a lost connection does. */
async function assertReadable (body) {
    try {
        await body.slice(0, 1).arrayBuffer();
    } catch ( cause ) {
        throw Object.assign(new Error('File not readable', { cause }), { reason: 'unreadable' });
    }
}

/**
 * Sends a visitor's files through an upload link, a few at a time. An item is
 * `waiting`, `sending`, `finishing`, `sent`, `cancelled` or `failed`, the last
 * with a `reason`. `held` says why nothing moves: it's `waiting` for the
 * server, or `interrupted`. `onchange` is called with each item that changed.
 */
export class LinkUploads {
    items = [];
    /** The link takes nothing any more. */
    ended = false;
    #api;
    #onchange;
    #queue = [];
    #running = 0;
    /** The smallest file the link had no room for. */
    #fullAt = Infinity;

    constructor ({ api, maxFileSize, onchange }) {
        this.#api = api;
        this.#onchange = onchange;
        this.maxFileSize = maxFileSize;
    }

    get active () {
        return this.items.some(({ state }) => ['waiting', 'sending', 'finishing'].includes(state));
    }

    get full () {
        return this.#fullAt < Infinity;
    }

    /** `isFolder` marks what a visitor dropped that has no bytes to send. */
    add (files) {
        this.#fullAt = Infinity;
        for ( const { file, isFolder } of files ) {
            const item = { name: file.name, size: isFolder ? 0 : file.size, file, session: null };
            const reason =
                (isFolder && 'folder') ||
                (! item.size && 'empty') ||
                (item.size > this.maxFileSize && 'tooLarge');
            this.items.push(item);
            this.#set(item, reason ? 'failed' : 'waiting', reason);
            if ( ! reason ) this.#queue.push(item);
        }
        this.#next();
    }

    /** Goes on with the parts that arrived, if that upload is still there. */
    retry (item) {
        this.#fullAt = Infinity;
        this.#set(item, 'waiting');
        this.#queue.push(item);
        this.#next();
    }

    cancel (item) {
        item.stop?.abort();
        this.#drop(item);
        this.#set(item, 'cancelled');
    }

    /** Frees the places of what is underway, as the page goes away. */
    leave () {
        for ( const { session, state } of this.items ) {
            if ( session && state !== 'sent' ) this.#giveUp(session);
        }
    }

    /** Bytes that arrived, or are on their way. */
    loaded ({ state, size, session }) {
        if ( state === 'sent' ) return size;
        return session ? [...session.loaded.values()].reduce((sum, bytes) => sum + bytes, 0) : 0;
    }

    // -- One file --

    #set (item, state, reason) {
        Object.assign(item, { state, reason, held: null });
        this.#onchange(item);
    }

    #next () {
        while ( this.#running < FILES_AT_ONCE && this.#queue.length ) {
            const item = this.#queue.shift();
            if ( item.state === 'waiting' ) item.run = this.#run(item, item.run);
        }
    }

    async #run (item, earlier) {
        item.stop = new AbortController();
        const { signal } = item.stop;
        item.ending = Promise.all([earlier, item.ending]);
        this.#running++;
        try {
            await this.#send(item, signal);
            this.#set(item, 'sent');
        } catch ( error ) {
            if ( ! signal.aborted ) this.#fail(item, error);
        } finally {
            this.#running--;
            this.#next();
        }
    }

    async #send (item, signal) {
        for ( let starts = 1; ; starts++ ) {
            this.#set(item, 'sending');
            try {
                item.session ??= await this.#start(item, signal);
                await this.#sendParts(item, signal);
                break;
            } catch ( error ) {
                const isLost = item.session && error.status && ! mayPass(error);
                if ( signal.aborted || ! isLost || starts === STARTS ) throw error;
                this.#drop(item);
            }
        }
        // From here on, only the visitor can have the file sent again.
        await this.#finish(item, signal);
    }

    #fail (item, error) {
        const reason = REASONS[error.code] ?? error.reason ?? (error.status ? 'failed' : 'connection');
        if ( error.maxFileSize ) this.maxFileSize = error.maxFileSize;
        if ( reason === 'full' ) this.#fullAt = Math.min(this.#fullAt, item.size);
        const { session } = item;
        // It may be there by the next try, which asks for that once more.
        if ( session && error.code === 'conflict' && ! session.isLate ) session.isLate = true;
        else if ( ! mayPass(error) ) this.#drop(item);
        this.#set(item, 'failed', reason);
        if ( reason === 'ended' ) this.#end();
    }

    #end () {
        this.ended = true;
        for ( const item of this.items ) {
            if ( item.state !== 'waiting' && item.state !== 'sending' ) continue;
            item.stop?.abort();
            this.#set(item, 'failed', 'ended');
        }
    }

    async #start (item, signal) {
        if ( item.size >= this.#fullAt ) {
            throw Object.assign(new Error('No room'), { code: 'upload_link_full', status: 409 });
        }
        // Until it has, it may hold the place that this one needs.
        await atMost(ENDING_MS, item.ending);
        signal.throwIfAborted();
        const { name, size } = item;
        const answer = await this.#persist(item, signal, () => this.#ask('/uploads', { name, size }));
        const session = { ...answer, etags: new Map(), loaded: new Map() };
        if ( signal.aborted ) await atMost(ENDING_MS, this.#giveUp(session));
        signal.throwIfAborted();
        return session;
    }

    async #sendParts (item, signal) {
        const { file, session } = item;
        const { partSize, etags, loaded } = session;
        const left = session.parts.filter(({ partNumber }) => ! etags.has(partNumber));
        // One part that fails for good stops the others.
        const stop = new AbortController();
        const abort = () => stop.abort();
        signal.addEventListener('abort', abort);
        const sendPart = async ({ partNumber, url }) => {
            const from = (partNumber - 1) * partSize;
            const body = file.slice(from, from + partSize);
            try {
                const etag = await put(url, body, stop.signal, (bytes) => {
                    loaded.set(partNumber, bytes);
                    item.held = null;
                    this.#onchange(item);
                });
                etags.set(partNumber, etag);
                loaded.set(partNumber, body.size);
            } catch ( error ) {
                loaded.delete(partNumber);
                // Without a connection some browsers can't read files either.
                if ( ! error.status && ! stop.signal.aborted && navigator.onLine ) await assertReadable(body);
                throw error;
            }
        };
        const sendRest = async () => {
            while ( left.length ) {
                const part = left.shift();
                await this.#persist(item, stop.signal, () => sendPart(part));
            }
        };
        try {
            await Promise.all(Array.from({ length: PARTS_AT_ONCE }, sendRest));
        } catch ( error ) {
            abort();
            throw error;
        } finally {
            signal.removeEventListener('abort', abort);
        }
    }

    async #finish (item, signal) {
        this.#set(item, 'finishing');
        const { uploadId, parts, etags } = item.session;
        const sent = parts.map(({ partNumber }) => ({ partNumber, etag: etags.get(partNumber) }));
        let conflicts = 0;
        await this.#persist(
            item, signal,
            () => this.#ask(`/uploads/${uploadId}/complete`, { parts: sent }),
            error => mayPass(error) || (error.code === 'conflict' && ++conflicts <= CONFLICTS),
        );
    }

    // -- Requests --

    /** Repeats `request` for as long as its failure may pass. */
    async #persist (item, signal, request, isWorthIt = mayPass) {
        let tries = 0;
        while ( true ) {
            signal.throwIfAborted();
            try {
                return await request();
            } catch ( error ) {
                if ( signal.aborted || tries === WAITS_MS.length || ! isWorthIt(error) ) throw error;
                item.held = error.status ? 'waiting' : 'interrupted';
                this.#onchange(item);
            }
            await pause(WAITS_MS[tries], signal);
            // The time without a connection doesn't count.
            if ( navigator.onLine ) tries++;
        }
    }

    async #ask (path, body) {
        const res = await fetch(`${this.#api}${path}`, {
            method: 'POST',
            credentials: 'omit',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(STALL_MS),
        });
        if ( res.ok ) return await res.json();
        let refusal;
        try {
            refusal = await res.json();
        } catch { /* Not from the API, so it has no code. */ }
        throw Object.assign(new Error(`HTTP ${res.status}`), {
            status: res.status, code: refusal?.code, maxFileSize: refusal?.maxFileSize,
        });
    }

    #drop (item) {
        if ( item.session ) item.ending = this.#giveUp(item.session);
        item.session = null;
    }

    async #giveUp ({ uploadId }) {
        try {
            // Outlives the page.
            await fetch(`${this.#api}/uploads/${uploadId}`, {
                method: 'DELETE', credentials: 'omit', keepalive: true,
            });
        } catch { /* The upload ends by itself when its time is up. */ }
    }
}
