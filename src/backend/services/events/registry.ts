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
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { AclMode } from '../acl/ACLService.js';
import { scheduleToken } from '../../stores/events/types.js';
import type { NotificationAudience } from '../notification/notificationTypes.js';
import { relativeTo } from './matcher.js';
import {
    KV_MATCH_SEPARATOR,
    NOTIF_MATCH_SEPARATOR,
    fsAnchorToken,
    kvAnchorTokens,
    notifAnchorToken,
    notifMatchOn,
    notifSubject,
    type FsOp,
    type SubjectFamily,
} from './subjects.js';

/**
 * The one place an internal bus event becomes a public subject. Fail closed: an
 * event with no entry here publishes nothing, so internal payloads cannot leak
 * through a new emit site. Every `fs.*`/`kv.*` key is either registered or
 * listed in `UNPUBLISHED_INTERNAL_EVENTS` with a reason.
 */

// -- Types ------------------------------------------------------------

export type DeliveryClass = 'broadcast' | 'single';

/** Fields a projection only has once it is addressed to one subscription. */
export interface DeliveryFields {
    /** True when the acting user is the subscription holder. */
    self: boolean;
    seq: number;
}

interface ProjectedEventBase extends DeliveryFields {
    id: string;
    subject: string;
    ts: number;
}

/** What an FS subscriber receives. Additive only — puter.js ships unversioned. */
export interface ProjectedFsEvent extends ProjectedEventBase {
    op: FsOp;
    uid: string;
    path: string;
    /** Present only on a `move` a subscribed folder lost the node from. */
    from?: string;
    /**
     * The change was made by server-side code running as the account (a worker,
     * or an events handler) rather than by the account directly.
     */
    viaWorker: boolean;
}

/**
 * What a KV subscriber receives. `key` stands where an FS event carries
 * `uid`/`path`: a KV change happens to a key in a namespace, and there is no
 * node to name.
 */
export interface ProjectedKvEvent extends ProjectedEventBase {
    op: KvOp;
    key: string;
    /**
     * What the key holds after the change — the written value, or `null` after
     * a `del`. Only on a subscription that asked for it, and only when the
     * value is small enough to inline; an `expire` never carries one.
     */
    value?: unknown;
    /** See {@link ProjectedFsEvent.viaWorker}. */
    viaWorker: boolean;
}

/**
 * What a notification subscriber receives.
 *
 * For postings, `id` is the row's own uid: a client that fetched a missed
 * notification and then received the live copy has to be able to tell they are
 * the same thing, and the mailbox uid is the only identity both halves share.
 * `uid` carries it under the name the mailbox verbs (`mark-ack`, `mark-shown`)
 * take.
 *
 * `notification` is the payload the caller sent, which is exactly what the
 * socket adapter puts on `notif.message` — a subscriber reading this channel
 * sees no less than the desktop does, and no internal row either. Dismissals
 * use a fresh dispatch id and omit the payload.
 */
export interface ProjectedNotifEvent extends ProjectedEventBase {
    op: 'post' | 'dismiss';
    uid: string;
    type: string;
    audience: NotificationAudience;
    /** App the notification is about; `null` for platform notifications. */
    appUid: string | null;
    notification?: Record<string, unknown>;
    /**
     * Present when the notification replaced an earlier one under the same uid.
     * `ts` is then the replacement time, the same on live and fetched copies,
     * so it versions the uid.
     */
    replaced?: true;
}

export type ProjectedEvent =
    | ProjectedFsEvent
    | ProjectedKvEvent
    | ProjectedNotifEvent;

export type GapReason =
    | 'matched_subscription_limit'
    | 'filter_evaluation_limit'
    | 'delivery_rate_limit'
    | 'backlog_overflow'
    // A suspension holds what it is owed only for as long as the suspension is
    // plausibly recoverable; past that the backlog goes and this stands in.
    | 'suspended_backlog_expired'
    // The handler refused the delivery outright, so it is not offered again.
    | 'handler_rejected';

/**
 * `gap` says an event existed and was not delivered. It rides the delivery
 * channel because a subscriber that never saw one would read the silence as
 * "nothing happened", and carries no `uid`/`path` — what was dropped is exactly
 * what it cannot name.
 */
export interface GapMarker {
    id: string;
    subject: string;
    op: 'gap';
    reason: GapReason;
    ts: number;
}

/** Either shape a subscriber can be handed. */
export type DeliverableEvent = ProjectedEvent | GapMarker;

/** The marker that stands in for `event`, carrying its id, subject and time. */
export const gapMarker = (
    event: Pick<DeliverableEvent, 'id' | 'subject' | 'ts'>,
    reason: GapReason,
): GapMarker => ({
    id: event.id,
    subject: event.subject,
    op: 'gap',
    reason,
    ts: event.ts,
});

export interface EventContextBase {
    key: EventKey;
    id: string;
    ts: number;
    /** Handler runs behind the change. Never projected. */
    handlerDepth?: number;
    /** Made by server-side code running as the account; see `viaWorkerOf`. */
    viaWorker?: boolean;
}

/** What dispatch knows about one committed filesystem change. */
export interface FsEventContext extends EventContextBase {
    entry: FSEntry;
    /** Existing ancestors of `entry`, deepest first. */
    ancestors: ReadonlyArray<{ uid: string; path: string }>;
    /**
     * Present only for a move: where `entry` lived before it. A folder in this
     * chain lost the node, and its subscribers hear about that only if this
     * rides along — `entry` and `ancestors` alone name where the node is now,
     * never where it left.
     */
    movedFrom?: {
        path: string;
        ancestors: ReadonlyArray<{ uid: string; path: string }>;
    };
}

/**
 * What dispatch knows about one committed KV change. The namespace is already
 * split, because both the anchor token and the cross-app gate need its parts.
 */
export interface KvEventContext extends EventContextBase {
    /** Owner of the namespace the key lives in. */
    userUuid: string;
    /** App whose namespace it is — not necessarily the subscriber's own. */
    appUid: string;
    kvKey: string;
    op: KvOp;
    /** The value after the change, once dispatch has decided it may ride. */
    value?: unknown;
    /** This key was private to the namespace's app when it changed. */
    noShare?: true;
}

/**
 * What dispatch knows about one persisted notification. The scope tuple rides
 * along because both the filter and the audience predicate need it, and the
 * recipient's uuid because the anchor token is the mailbox.
 */
export interface NotifEventContext extends EventContextBase {
    dismissed?: true;
    userId: number;
    userUuid: string;
    uid: string;
    type: string;
    audience: NotificationAudience;
    appUid: string | null;
    notification: Record<string, unknown>;
    /** An earlier notification replaced in place; `ts` is when. */
    replaced?: true;
}

export type FsDeliveryContext = FsEventContext & DeliveryFields;
export type KvDeliveryContext = KvEventContext & DeliveryFields;
export type NotifDeliveryContext = NotifEventContext & DeliveryFields;

/** How one family's filters are compiled and what they are tested against. */
export interface MatchSpec {
    /** Delimiter a single `*` will not cross in this family's filters. */
    matchSeparator: string | null;
    /**
     * The value one row's filter is tested against, or `null` when the event is
     * outside that row's anchor.
     */
    matchScope: (anchorPath: string, matchOn: string) => string | null;
}

/**
 * One registry entry. Generic over what its family's dispatch carries and what
 * its subscribers receive, so an FS entry cannot be handed a KV event and the
 * two projections need not pretend to share a shape.
 */
export interface SubjectSpec<
    C extends EventContextBase,
    P extends ProjectedEvent,
> extends MatchSpec {
    family: SubjectFamily;
    subject: string;
    internal: readonly EventKey[];
    tokens: (event: C) => string[];
    /** What a match filter globs against. */
    matchOn: (event: C) => string;
    project: (delivery: C & DeliveryFields) => P;
}

export interface FsPublicSubject extends SubjectSpec<
    FsEventContext,
    ProjectedFsEvent
> {
    family: 'fs';
    /** ACL mode required to subscribe to the anchor. */
    mode: AclMode;
}

export interface KvPublicSubject extends SubjectSpec<
    KvEventContext,
    ProjectedKvEvent
> {
    family: 'kv';
}

export interface NotifPublicSubject extends SubjectSpec<
    NotifEventContext,
    ProjectedNotifEvent
> {
    family: 'notif';
}

export type PublicSubject =
    | FsPublicSubject
    | KvPublicSubject
    | NotifPublicSubject;

export interface UnpublishedInternalEvent {
    event: EventKey;
    reason: string;
}

// -- FS projections ---------------------------------------------------

// Dispatch walks up, so a folder subscription is stored under that folder's
// uid alone and a deep write still matches. A move also walks up the chain it
// left, or the folder it left would never see the node go.
const fsTokens = (event: FsEventContext): string[] => [
    ...new Set([
        fsAnchorToken(event.entry.uid),
        ...event.ancestors.map((ancestor) => fsAnchorToken(ancestor.uid)),
        ...(event.movedFrom?.ancestors.map((ancestor) =>
            fsAnchorToken(ancestor.uid),
        ) ?? []),
    ]),
];

const fsMatchOn = (event: FsEventContext): string => event.entry.path;

const fsProject =
    (op: FsOp) =>
    (delivery: FsDeliveryContext): ProjectedFsEvent => ({
        id: delivery.id,
        subject: `fs:${delivery.entry.uid}:${op}`,
        op,
        uid: delivery.entry.uid,
        path: delivery.entry.path,
        ...(delivery.movedFrom ? { from: delivery.movedFrom.path } : {}),
        self: delivery.self,
        viaWorker: delivery.viaWorker === true,
        ts: delivery.ts,
        seq: delivery.seq,
    });

// -- KV projections ---------------------------------------------------

// The exact key first, then its prefixes: a key-level subscription and a
// prefix-level one are different tokens, which is what makes `kv:<app>:cart`
// mean the key and `kv:<app>:cart:*` mean everything under it.
const kvTokens = (event: KvEventContext): string[] =>
    kvAnchorTokens(event.userUuid, event.appUid, event.kvKey);

const kvMatchOn = (event: KvEventContext): string => event.kvKey;

// A KV filter is written against the whole key rather than a suffix of it, so
// the anchor prefix does not narrow what the pattern sees.
const kvMatchScope = (_anchorPath: string, key: string): string => key;

const kvProject = (delivery: KvDeliveryContext): ProjectedKvEvent => ({
    id: delivery.id,
    subject: `kv:${delivery.appUid}:${delivery.kvKey}`,
    op: delivery.op,
    key: delivery.kvKey,
    ...(delivery.value !== undefined ? { value: delivery.value } : {}),
    self: delivery.self,
    viaWorker: delivery.viaWorker === true,
    ts: delivery.ts,
    seq: delivery.seq,
});

// -- Notification projections -----------------------------------------

/** The mailbox is the anchor; which slice of it a row wants is the filter. */
const notifTokens = (event: NotifEventContext): string[] => [
    notifAnchorToken(event.userUuid),
];

const notifMatchTarget = (event: NotifEventContext): string =>
    notifMatchOn(event.appUid ?? event.userUuid, event.audience);

const notifMatchScope = (_anchorPath: string, slice: string): string => slice;

const notifProject = (delivery: NotifDeliveryContext): ProjectedNotifEvent => ({
    id: delivery.dismissed ? delivery.id : delivery.uid,
    subject: notifSubject(
        delivery.appUid ?? delivery.userUuid,
        delivery.audience,
    ),
    op: delivery.dismissed ? 'dismiss' : 'post',
    uid: delivery.uid,
    type: delivery.type,
    audience: delivery.audience,
    appUid: delivery.appUid,
    ...(delivery.dismissed ? {} : { notification: delivery.notification }),
    ...(delivery.replaced ? { replaced: true as const } : {}),
    self: delivery.self,
    ts: delivery.ts,
    seq: delivery.seq,
});

// -- Schedule ticks ---------------------------------------------------

/**
 * What a schedule's handler is handed as `event`. No bus event stands behind
 * it, so it has no registry entry: the runner builds it from the slot it fires.
 * Additive only, as for the other projections.
 */
export interface ScheduleEvent {
    /** `schedule:<scheduleId>`. */
    subject: string;
    op: 'tick';
    /** `${scheduleId}:${scheduledFor}`: the same across retries of one slot. */
    id: string;
    scheduleId: string;
    /** The slot this run is for, in epoch ms. */
    scheduledFor: number;
    /** When the invocation was sent; stamped as it goes out. */
    firedAt?: number;
    /** Slots skipped since the last one that ran. */
    missed: number;
    /** Set when `missed` stopped counting at its cap. */
    missedCapped?: true;
    /** Attempts at this slot, this one included. */
    attempt: number;
}

/** The {@link ScheduleEvent} of one run. Called by extensions. */
export const projectScheduleTick = (tick: {
    scheduleId: string;
    scheduledFor: number;
    missed: number;
    missedCapped: boolean;
    attempt: number;
}): ScheduleEvent => ({
    subject: scheduleToken(tick.scheduleId),
    op: 'tick',
    id: `${tick.scheduleId}:${tick.scheduledFor}`,
    scheduleId: tick.scheduleId,
    scheduledFor: tick.scheduledFor,
    missed: tick.missed,
    ...(tick.missedCapped ? { missedCapped: true as const } : {}),
    attempt: tick.attempt,
});

// -- Registry ---------------------------------------------------------

export const PUBLIC_SUBJECTS = [
    {
        family: 'fs',
        subject: 'fs:*:write',
        internal: ['fs.write.file'],
        mode: 'list',
        tokens: fsTokens,
        matchOn: fsMatchOn,
        matchSeparator: '/',
        matchScope: relativeTo,
        project: fsProject('write'),
    },
    {
        family: 'fs',
        subject: 'fs:*:add',
        internal: ['fs.create.file', 'fs.create.directory'],
        mode: 'list',
        tokens: fsTokens,
        matchOn: fsMatchOn,
        matchSeparator: '/',
        matchScope: relativeTo,
        project: fsProject('add'),
    },
    {
        family: 'fs',
        subject: 'fs:*:move',
        internal: ['fs.move.node', 'fs.rename'],
        mode: 'list',
        tokens: fsTokens,
        matchOn: fsMatchOn,
        matchSeparator: '/',
        matchScope: relativeTo,
        project: fsProject('move'),
    },
    {
        family: 'fs',
        subject: 'fs:*:remove',
        internal: ['fs.remove.node'],
        mode: 'list',
        tokens: fsTokens,
        matchOn: fsMatchOn,
        matchSeparator: '/',
        matchScope: relativeTo,
        project: fsProject('remove'),
    },
    {
        family: 'fs',
        subject: 'fs:*:meta',
        internal: ['fs.metadata.updated'],
        mode: 'list',
        tokens: fsTokens,
        matchOn: fsMatchOn,
        matchSeparator: '/',
        matchScope: relativeTo,
        project: fsProject('meta'),
    },
    {
        family: 'kv',
        subject: 'kv:*',
        internal: ['kv.mutated'],
        tokens: kvTokens,
        matchOn: kvMatchOn,
        matchSeparator: KV_MATCH_SEPARATOR,
        matchScope: kvMatchScope,
        project: kvProject,
    },
    {
        family: 'notif',
        subject: 'notif:*',
        internal: ['notif.created', 'notif.acknowledged'],
        tokens: notifTokens,
        matchOn: notifMatchTarget,
        matchSeparator: NOTIF_MATCH_SEPARATOR,
        matchScope: notifMatchScope,
        project: notifProject,
    },
] as const satisfies readonly PublicSubject[];

export const UNPUBLISHED_INTERNAL_EVENTS = [
    {
        event: 'fs.copy.node',
        reason: 'Reports that a backing object was duplicated, for extensions that mirror it — the copied entry itself publishes as `add` through its own create dispatch.',
    },
    {
        event: 'fs.copy.root',
        reason: 'A node-local report of one copy call as a whole; each entry it makes publishes as `add`.',
    },
    {
        event: 'fs.create.shortcut',
        reason: 'A shortcut names another node, so the projection has to say whether `uid`/`path` describe the link or its target.',
    },
    {
        event: 'fs.create.symlink',
        reason: 'Same unresolved link-versus-target question as a shortcut.',
    },
    {
        event: 'fs.purge.files',
        reason: 'Asks extensions to drop what they derived from files of an account being deleted; nobody is left to subscribe.',
    },
    {
        event: 'fs.read.file',
        reason: 'A read changes nothing, and who reads a file is not for its other readers to know.',
    },
    {
        event: 'fs.remove.root',
        reason: 'A node-local report of one delete call as a whole; each entry it removes publishes as `remove`.',
    },
    {
        event: 'fs.storage.upload-progress',
        reason: 'Progress ticks within one upload, not a committed change; the finished write publishes as `add` or `write`.',
    },
    {
        event: 'kv.flushed',
        reason: 'No subject addresses "the whole namespace went": the grammar anchors on a key or a prefix, and fanning a flush out per key would report keys a truncated enumeration never saw.',
    },
    {
        event: 'kv.share.retired',
        reason: 'A share handle stopping is not a change to any key; it ends the subscriptions made through the handle rather than being delivered to them.',
    },
    {
        event: 'notif.written',
        reason: 'A node-local hook after a notification is written, for extensions; the notification itself publishes through `notif.created`.',
    },
    {
        event: 'notif.delivery.settled',
        reason: 'A node-local report on how the live socket copy of a notification went; the notification itself publishes through `notif.created`.',
    },
    {
        event: 'notif.handled',
        reason: 'A node-local report that a page saw a notification live, for extensions deciding whether to push it; not a change to the notification.',
    },
] as const satisfies readonly UnpublishedInternalEvent[];

// Every `fs.*`/`kv.*`/`notif.*` bus key needs a decision. A new key that is in
// neither list fails to compile here, naming itself in the error.
type AssertNever<T extends never> = T;
type SubscribableBusKey = Extract<
    EventKey,
    `fs.${string}` | `kv.${string}` | `notif.${string}`
>;
type DecidedBusKey =
    | (typeof PUBLIC_SUBJECTS)[number]['internal'][number]
    | (typeof UNPUBLISHED_INTERNAL_EVENTS)[number]['event'];
type _UndecidedBusKey = AssertNever<Exclude<SubscribableBusKey, DecidedBusKey>>;

// -- Lookup -----------------------------------------------------------

const byInternalKey = new Map<EventKey, PublicSubject>();
for (const entry of PUBLIC_SUBJECTS) {
    for (const key of entry.internal) byInternalKey.set(key, entry);
}

/** Fail-closed: no entry means the event publishes nothing. */
export const lookupPublicSubject = (key: EventKey): PublicSubject | undefined =>
    byInternalKey.get(key);

/** The FS entry for a bus key, or `undefined` for anything else. */
export const lookupFsSubject = (key: EventKey): FsPublicSubject | undefined => {
    const found = lookupPublicSubject(key);
    return found?.family === 'fs' ? found : undefined;
};

/** The KV entry for a bus key, or `undefined` for anything else. */
export const lookupKvSubject = (key: EventKey): KvPublicSubject | undefined => {
    const found = lookupPublicSubject(key);
    return found?.family === 'kv' ? found : undefined;
};

/** The notification entry for a bus key, or `undefined` for anything else. */
export const lookupNotifSubject = (
    key: EventKey,
): NotifPublicSubject | undefined => {
    const found = lookupPublicSubject(key);
    return found?.family === 'notif' ? found : undefined;
};
