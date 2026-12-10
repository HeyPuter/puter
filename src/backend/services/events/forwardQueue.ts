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

import type { EventKey, KvOp } from '../../clients/event/types.js';
import { finalFlush } from '../../util/gracefulShutdown.js';
import type { DeliverableEvent, GapMarker } from './registry.js';

/**
 * The addressed peer queue: one batch per peer per window, never one request
 * per event.
 *
 * Separate from the all-peers generation fan because almost nothing about that
 * queue suits this traffic. Its window is sized for cache invalidations and is
 * far too long for a delivery a client is waiting on; its transport opens a
 * fresh connection per send, which is invisible at that cadence and dominant at
 * this one; and it drops the oldest entries on overflow behind a log line,
 * which would break the one promise this system makes about loss — that it is
 * always observable. Here an overflow is reported to the subscriptions that
 * lost events, and alarms.
 *
 * Batching also amortises the two fixed costs of a signed send, the shared
 * counter that allocates the anti-replay nonce and the signature over the body,
 * across everything in the window instead of paying both per event.
 */

// -- Wire ------------------------------------------------------------

/** One event handed to whichever region holds the socket for it. */
export interface ForwardDelivery {
    kind: 'delivery';
    /** Who the delivery is for, and which app's room it lands in. */
    userId: number;
    appUid: string | null;
    subId: string;
    event: DeliverableEvent;
    /** Set on a `single`: the far side asks the client to settle it. */
    ackRequired?: true;
    ackId?: string;
    /** The region holding the lease, which is where the ack has to end up. */
    origin?: string;
    /** Client skips its handler: the event is past the handler-chain limit. */
    skipHandler?: true;
    /**
     * Set on a queued delivery with a worker behind it: only connections that
     * run the subscription's handler get it, and with none it is declined.
     */
    toHandlers?: true;
}

/** A client's settle, on its way back to the region that owns the lease. */
export interface ForwardAck {
    kind: 'ack';
    userId: number;
    subId: string;
    entryId: string;
}

/** A client's decline, on its way back to the region that owns the lease. */
export interface ForwardNack {
    kind: 'nack';
    userId: number;
    subId: string;
    entryId: string;
    reason: 'no_handler' | 'retriable' | 'terminal';
}

/** Region R now has (or no longer has) session watchers on one anchor token. */
export interface ForwardWatch {
    kind: 'watch';
    op: 'add' | 'drop';
    /** Owner of the anchor keyspace the token lives in. */
    userId: number;
    token: string;
}

/** One committed change, replayed against another region's session rows. */
export interface ForwardEvent {
    kind: 'event';
    family: 'fs' | 'kv' | 'notif';
    ownerUserId: number;
    /** Who caused it, so `self` is right on the far side. */
    actingUserId?: number;
    /** Made by server-side code, so `viaWorker` is right on the far side. */
    viaWorker?: true;
    /** The emitter's event id and timestamp, kept so the two copies match. */
    id: string;
    ts: number;
    /** Only session rows are evaluated: durable rows already crossed by row. */
    sessionOnly: true;
    /** Never re-forwarded. Present so a future multi-hop cannot loop. */
    hop: 1;
    fs?: {
        key: EventKey;
        entry: { uid: string; path: string; userId: number; isDir?: boolean };
        ancestors: Array<{ uid: string; path: string }>;
        movedFrom?: {
            path: string;
            ancestors: Array<{ uid: string; path: string }>;
        };
    };
    notif?: {
        userUuid: string;
        uid: string;
        type: string;
        audience: string;
        appUid: string | null;
        value: Record<string, unknown>;
        dismissed?: true;
        replaced?: true;
        handlerDepth?: number;
    };
    kv?: {
        userUuid: string;
        appUid: string;
        kvKey: string;
        op: KvOp;
        /** The value after the change, when it is small enough to carry. */
        value?: unknown;
        /** The key was private to its namespace's app when it changed. */
        noShare?: true;
    };
}

/** A subscription-set or presence generation moved in another region. */
export interface ForwardBump {
    kind: 'bump';
    userId: number;
    generation: number;
    /** Which cache the receiver invalidates. */
    scope: 'subscription' | 'presence';
    /** `subscription` scope only: whether the table changed. */
    durable: boolean;
}

export type ForwardItem =
    | ForwardDelivery
    | ForwardAck
    | ForwardNack
    | ForwardWatch
    | ForwardEvent
    | ForwardBump;

/** One batch, as a peer receives it. */
export interface ForwardBatch {
    /**
     * Sending region, so the receiver can address a reply. Informational only
     * on the receiving side — it is the sender's own claim, and the signed
     * peer-id header is what the receiver acts on.
     */
    from: string;
    items: ForwardItem[];
}

/**
 * What a peer answers. `noWatch` names anchor tokens the receiver holds no
 * session row for at all — the sender prunes those out of its remote-watch
 * index. A pair the receiver holds no socket for is not reported: the receiver
 * retires its own presence item instead.
 */
export interface ForwardReply {
    noWatch?: Array<{ userId: number; token: string }>;
}

// -- Bounds ----------------------------------------------------------

/**
 * How long items wait for company. Deliveries are already debounced an order of
 * magnitude longer upstream, so nothing perceives this.
 */
export const FORWARD_FLUSH_MS = 25;

/** Items and bytes one batch takes off the queue, whichever bound trips first. */
export const FORWARD_MAX_ITEMS = 200;
export const FORWARD_MAX_BYTES = 256 * 1024;

/** Items held for one peer before the oldest are shed with markers. */
export const FORWARD_MAX_QUEUED = 5_000;

/**
 * Bytes held for one peer before the oldest are shed with markers. The count
 * bound alone leaves memory unbounded, since nothing caps an item's own size.
 */
export const FORWARD_MAX_QUEUED_BYTES = 32 * 1024 * 1024;

export interface ForwardQueueOptions {
    flushMs?: number;
    maxItems?: number;
    maxBytes?: number;
    maxQueued?: number;
    maxQueuedBytes?: number;
    /** Ships one batch. Rejection is a lost batch, not a retry. */
    send: (peerId: string, items: ForwardItem[]) => Promise<void>;
    /**
     * A batch whose send rejected. Whatever it returns is queued for the next
     * window, the same way `onOverflow`'s markers are.
     */
    onSendFailed: (peerId: string, lost: ForwardItem[]) => ForwardItem[] | void;
    /**
     * Items the queue could not hold. Never silent. Whatever it returns is
     * queued in their place — the markers that say something was lost — and is
     * not itself held to the bound, so a shed cannot cascade.
     */
    onOverflow: (
        peerId: string,
        dropped: ForwardItem[],
    ) => ForwardItem[] | void;
}

interface PeerQueue {
    items: ForwardItem[];
    bytes: number;
    timer: ReturnType<typeof setTimeout> | null;
    flushing: Promise<void> | null;
}

export class PeerForwardQueue {
    readonly #peers = new Map<string, PeerQueue>();
    readonly #options: Required<ForwardQueueOptions>;
    #stopped = false;

    constructor(options: ForwardQueueOptions) {
        this.#options = {
            flushMs: options.flushMs ?? FORWARD_FLUSH_MS,
            maxItems: options.maxItems ?? FORWARD_MAX_ITEMS,
            maxBytes: options.maxBytes ?? FORWARD_MAX_BYTES,
            maxQueued: options.maxQueued ?? FORWARD_MAX_QUEUED,
            maxQueuedBytes: options.maxQueuedBytes ?? FORWARD_MAX_QUEUED_BYTES,
            send: options.send,
            onOverflow: options.onOverflow,
            onSendFailed: options.onSendFailed,
        };
    }

    /** Queue one item for one peer, flushing early once a bound trips. */
    push(peerId: string, item: ForwardItem): void {
        if (this.#stopped) return;
        const queue = this.#queueFor(peerId);
        queue.items.push(item);
        queue.bytes += sizeOf(item);

        const { maxQueued, maxQueuedBytes, maxItems, maxBytes, flushMs } =
            this.#options;
        // Independent bounds: either can trip with the other well under.
        let dropped: ForwardItem[] = [];
        if (queue.items.length > maxQueued)
            dropped = dropped.concat(
                shed(queue, queue.items.length - maxQueued),
            );
        if (queue.bytes > maxQueuedBytes)
            dropped = dropped.concat(shedBytes(queue, maxQueuedBytes));
        if (dropped.length > 0) {
            // Appended here, past the bound check: a replacement sent back
            // through `push` would trip the bound it just made room under and
            // shed the next item, and so on down the whole queue.
            append(queue, this.#options.onOverflow(peerId, dropped));
        }

        if (
            !queue.flushing &&
            (queue.items.length >= maxItems || queue.bytes >= maxBytes)
        ) {
            void this.flush(peerId);
            return;
        }
        if (queue.timer) return;
        queue.timer = setTimeout(() => {
            queue.timer = null;
            void this.flush(peerId);
        }, flushMs);
        queue.timer.unref?.();
    }

    /** Ship whatever is held for one peer. */
    flush(peerId: string): Promise<void> {
        const queue = this.#peers.get(peerId);
        if (!queue) return Promise.resolve();
        if (queue.flushing) return queue.flushing;
        if (queue.items.length === 0) return Promise.resolve();
        if (queue.timer) {
            clearTimeout(queue.timer);
            queue.timer = null;
        }

        queue.flushing = this.#send(peerId, queue);
        return queue.flushing;
    }

    async #send(peerId: string, queue: PeerQueue): Promise<void> {
        const { maxItems, maxBytes } = this.#options;
        const batch = takeBatch(queue, maxItems, maxBytes);
        try {
            // Register the in-flight promise before a send can throw synchronously.
            await Promise.resolve();
            await this.#options.send(peerId, batch);
        } catch (err) {
            // A lost batch is a lost at-most-once delivery, and a `single`
            // still has its lease to pace the next attempt. Re-queuing would
            // hand the client an event whose moment has passed.
            console.warn(`[events] forward to ${peerId} failed`, err);
            append(queue, this.#options.onSendFailed(peerId, batch));
        } finally {
            queue.flushing = null;
            if (queue.items.length > 0 && !this.#stopped) {
                // What is left past a bound goes now, as a fresh push would;
                // anything less gets the next window.
                if (queue.items.length >= maxItems || queue.bytes >= maxBytes)
                    void this.flush(peerId);
                else if (!queue.timer) {
                    queue.timer = setTimeout(() => {
                        queue.timer = null;
                        void this.flush(peerId);
                    }, this.#options.flushMs);
                    queue.timer.unref?.();
                }
            }
        }
    }

    async flushAll(): Promise<void> {
        await finalFlush('events', async (deadline) => {
            await Promise.allSettled(
                [...this.#peers.entries()].map(async ([id, queue]) => {
                    // A batch is bounded, so a backlog takes several sends.
                    while (Date.now() < deadline) {
                        if (queue.flushing) await queue.flushing;
                        else if (queue.items.length > 0) await this.flush(id);
                        else return;
                    }
                }),
            );
        });
    }

    stop(): void {
        this.#stopped = true;
        for (const queue of this.#peers.values()) {
            if (queue.timer) clearTimeout(queue.timer);
            queue.timer = null;
        }
    }

    #queueFor(peerId: string): PeerQueue {
        const held = this.#peers.get(peerId);
        if (held) return held;
        const queue: PeerQueue = {
            items: [],
            bytes: 0,
            timer: null,
            flushing: null,
        };
        this.#peers.set(peerId, queue);
        return queue;
    }
}

const append = (queue: PeerQueue, items: ForwardItem[] | void): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
        queue.items.push(item);
        queue.bytes += sizeOf(item);
    }
};

const sizeOf = (item: ForwardItem): number => {
    try {
        return Buffer.byteLength(JSON.stringify(item));
    } catch {
        return 0;
    }
};

/** The oldest items one batch carries: at least one, then within both bounds. */
const takeBatch = (
    queue: PeerQueue,
    maxItems: number,
    maxBytes: number,
): ForwardItem[] => {
    let count = 0;
    let bytes = 0;
    while (count < queue.items.length && count < maxItems) {
        const size = sizeOf(queue.items[count]);
        if (count > 0 && bytes + size > maxBytes) break;
        bytes += size;
        count++;
    }
    queue.bytes = Math.max(0, queue.bytes - bytes);
    return queue.items.splice(0, count);
};

export const isGapMarker = (
    item: ForwardItem,
): item is ForwardDelivery & { event: GapMarker } =>
    item.kind === 'delivery' && item.event.op === 'gap';

/**
 * Take `count` items off the old end, deliveries before markers: a marker is
 * the one thing saying events were lost, so it is the last thing to go. Bytes
 * come off per dropped item rather than being re-summed over the queue, which
 * at the bound would walk every held item for every drop.
 */
const shed = (queue: PeerQueue, count: number): ForwardItem[] => {
    const dropped: ForwardItem[] = [];
    for (let i = 0; i < queue.items.length && dropped.length < count; ) {
        if (isGapMarker(queue.items[i])) {
            i++;
            continue;
        }
        dropped.push(queue.items[i]);
        queue.items.splice(i, 1);
    }
    // Nothing but markers left to give: the oldest of those go too.
    while (dropped.length < count && queue.items.length > 0)
        dropped.push(queue.items.shift() as ForwardItem);
    for (const item of dropped) queue.bytes -= sizeOf(item);
    if (queue.bytes < 0) queue.bytes = 0;
    return dropped;
};

/**
 * `shed`'s priority order — oldest first, deliveries before markers — bounded
 * by held bytes instead of item count.
 */
const shedBytes = (queue: PeerQueue, maxBytesHeld: number): ForwardItem[] => {
    const dropped: ForwardItem[] = [];
    let remaining = queue.bytes;
    for (let i = 0; i < queue.items.length && remaining > maxBytesHeld; ) {
        if (isGapMarker(queue.items[i])) {
            i++;
            continue;
        }
        remaining -= sizeOf(queue.items[i]);
        dropped.push(queue.items[i]);
        queue.items.splice(i, 1);
    }
    // Nothing but markers left to give: the oldest of those go too.
    while (remaining > maxBytesHeld && queue.items.length > 0) {
        const item = queue.items.shift() as ForwardItem;
        remaining -= sizeOf(item);
        dropped.push(item);
    }
    queue.bytes = Math.max(0, remaining);
    return dropped;
};
