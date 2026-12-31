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

import { createHash } from 'node:crypto';
import { posix as pathPosix } from 'node:path';
import type { TransformCallback } from 'node:stream';
import { finished, Readable, Transform } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { v4 as uuidv4 } from 'uuid';
import type {
    EventKey,
    EventMap,
    EventMetadata,
} from '../../clients/event/types.js';
import {
    Actor,
    actingUserId,
    handlerDepthOf,
    isAccountContext,
    isAppActor,
    isPlainUserActor,
    isSystemActor,
    viaWorkerOf,
} from '../../core/actor.js';
import { Context } from '../../core/context.js';
import { HttpError } from '../../core/http/HttpError.js';
import { asNumber } from '../../core/http/requestBody.js';
import {
    AncestorChain,
    FSEntry,
    FSEntryCreateInput,
    FSEntryWriteInput,
    hasNoBackingS3Object,
    PendingUploadCreateInput,
    PendingUploadSession,
} from '../../stores/fs/FSEntry.js';
import type { FSEntryPage } from '../../stores/fs/FSEntryStore.js';
import {
    clampSignedUploadExpirySeconds,
    isIncompleteBodyError,
    isInvalidRangeError,
    isKeptVersion,
    UploadBodyStalledError,
    isMissingObjectError,
    isRejectedPartsError,
} from '../../stores/fs/S3ObjectStore.js';
import { toUploadReservationBytes } from '../../stores/fs/UploadReservationStore.js';
import type {
    MultipartCompletePart,
    ObjectHead,
    ServerUploadInput,
    SignedUploadResult,
} from '../../stores/fs/s3Types.js';
import {
    isPurgeRoot,
    type FSEntryStore,
    unexpectedWriteTarget,
    writeTargetChanged,
} from '../../stores/fs/FSEntryStore.js';
import type { puterStores } from '../../stores/index.js';
import type { LayerInstances } from '../../types.js';
import {
    awaitLater,
    runWithConcurrencyLimit,
    runWithConcurrencyLimitSettled,
} from '../../util/concurrency.js';
import {
    isMissingParentViolation,
    isUniqueViolation,
} from '../../util/dbError.js';
import { entryNamesMatch, foldCase } from '../../util/entryNames.js';
import {
    assertFileLibraryEnabled,
    fileLibraryFor,
    fileLibrarySwitches,
} from '../../util/fileLibrary.js';
import { withRedisLock } from '../../util/redisLock.js';
import { AclMode } from '../acl/ACLService.js';
import type { puterServices } from '../index.js';
import type { JobRunContext } from '../jobs/JobScheduler.js';
import {
    APP_DATA_FS_MODE_CLASSES,
    appDataFolderPages,
    appDataOwnerOf,
    appDataPermission,
    appDataRootPath,
    appDataSharingAllowed,
    carriesClosedAppData,
    closedAppDataOwners,
} from '../permission/appDataScopes.js';
import { MANAGE_PERM_PREFIX } from '../permission/consts.js';
import {
    fsEntryPermission,
    parseFsPathPermission,
} from '../permission/fsPathPermission.js';
import { PermissionUtil } from '../permission/permissionUtil.js';
import { PuterService } from '../types.js';
import {
    versionsUnavailable,
    type WrittenVersion,
} from './FileVersionService.js';
import {
    isOwnersTrash,
    isTildePath,
    normalizeAbsolutePath,
} from './resolveNode.js';
import type {
    BatchWritePrepareRequest,
    BinaryPayload,
    CompleteWriteRequest,
    CompleteWriteResponse,
    HeldUploadReservation,
    NormalizedWriteInput,
    PreparedBatchWrite,
    PreparedBatchWriteItem,
    SignedWriteRequest,
    SignedWriteResponse,
    SignMultipartPartsRequest,
    SignMultipartPartsResponse,
    UploadByteBudget,
    UploadedBatchWriteItem,
    UploadMode,
    UploadPayload,
    UploadPreparedBatchItemInput,
    UploadProgressTrackerLike,
    WriteRequest,
    WriteResponse,
} from './types.js';

const DEFAULT_CONTENT_TYPE = 'application/octet-stream';
const DEFAULT_SIGNED_UPLOAD_EXPIRY_SECONDS = 60 * 15;
/** Events-API dispatches one batch of changes runs at once. */
const EVENT_DISPATCH_CONCURRENCY = 8;
/** Inserts and S3 copies one page of a copy runs at once. */
const COPY_CONCURRENCY = 8;
/** An overwriting directory copy that runs longer stops holding its destination. */
const COPY_LOCK_TTL_MS = 5 * 60_000;
/** It waits 5 seconds for another one onto the same destination. */
const COPY_LOCK_ATTEMPTS = 21;
const COPY_LOCK_RETRY_MS = 250;
/** Entries one directory copy may create, the directory itself included. */
export const MAX_COPY_ENTRIES = 50_000;
/** Bytes of metadata a write may set. It isn't counted as stored bytes. */
export const MAX_ENTRY_METADATA_BYTES = 2048;

/**
 * Storage-allowance sentinel meaning "don't enforce a quota on this write".
 *
 * Also what an unmetered installation reports as its allowance max. Pass it as
 * the `storageAllowanceMax` argument for writes the system performs on a user's
 * behalf — small, bounded artifacts a full account must not be able to block.
 * It is a server-side argument only: never derive it from request input, or a
 * caller could opt itself out of its own quota.
 */
export const UNLIMITED_STORAGE_ALLOWANCE = Number.MAX_SAFE_INTEGER;

// Held past a lease's signed-URL expiry so a client finishing right at the
// deadline still settles or aborts before the lease would otherwise lapse.
const UPLOAD_RESERVATION_GRACE_MS = 5 * 60_000;
// How long a completed lease still counts as pending after settling, so a
// replica that hasn't caught up to the commit doesn't undercount usage.
const UPLOAD_RESERVATION_SETTLE_MS = 60_000;
/** Signed uploads one storage owner may have outstanding at once. */
export const MAX_PENDING_UPLOADS_PER_OWNER = 10_000;
/** How long after bytes are copied onto a file its size is checked against them. */
export const SIZE_CHECK_DELAY_MS = 10_000;
/** Tries at making a file's row describe a restored version, and their spacing. */
const RESTORE_ROW_ATTEMPTS = 4;
const RESTORE_ROW_RETRY_MS = 100;
/**
 * How long a restore has to finish by itself before its task looks: a minute,
 * and two more per GB, which is copied twice.
 */
const RESTORE_TASK_DELAY_MS = 60_000;
const RESTORE_TASK_DELAY_MS_PER_BYTE = (2 * 60_000) / 1024 ** 3;
/** Names the restore that made an object, in the object's metadata. */
const RESTORE_MARK = 'puter-restore';
/** What a restore's task saves once only the staged copy is left to delete. */
const RESTORE_RECORDED = 'recorded';
/** Parts of a large version a restore copies at once: it is copied twice. */
const RESTORE_PARTS_AT_ONCE = 4;
/** How long a write, copy or restore done here may hold the room it needs. */
const STORE_RESERVATION_SECONDS = 60 * 60;

const RESERVED_METADATA_KEYS: readonly string[] = ['objectKey'];

/**
 * Trash bookkeeping: `original_path`/`original_name` steer where a later
 * restore lands. Only `move`'s own trash step may set them — never a write.
 */
const CLIENT_TRASH_METADATA_KEYS: readonly string[] = [
    'original_path',
    'original_name',
    'trashed_ts',
];

/**
 * The app whose `AppData` subtree `path` sits in, when that app is not
 * `ownAppUid` — i.e. the target of a cross-app access. Null for anything else.
 * Lowercase, as app uids are; the folder name may be stored in any case.
 */
const foreignAppDataOwner = (
    path: string,
    username: string,
    ownAppUid: string,
): string | null => {
    if (path.split('/')[1] !== username) return null;
    const appUid = appDataOwnerOf(path);
    if (!appUid || appUid === ownAppUid.toLowerCase()) return null;
    return appUid;
};

const carriesClosedAppDataError = (verb: string) =>
    new HttpError(
        403,
        `Cannot ${verb} a folder holding another app's private data`,
        { legacyCode: 'forbidden' },
    );

const storageLimitError = () =>
    new HttpError(413, 'Storage limit reached', {
        legacyCode: 'storage_limit_reached',
    });

/** The store sends the type as a header; one that can't be sent is refused. */
const assertStorableContentType = (contentType: unknown): void => {
    if (contentType === undefined || contentType === null) return;
    if (
        typeof contentType === 'string' &&
        /^[\t\x20-\x7e\x80-\xff]*$/.test(contentType)
    ) {
        return;
    }
    throw new HttpError(400, 'Invalid `contentType`', {
        legacyCode: 'bad_request',
    });
};

/**
 * What a streamed body may take: its declared size when it has one, else the
 * owner's free storage. A size of 0 is how streamed writes say "unknown".
 */
const streamBudgetFor = (
    declaredSize: number,
    storageBudget: UploadByteBudget | undefined,
): UploadByteBudget | undefined => {
    if (declaredSize > 0) {
        return {
            remaining: declaredSize,
            overflow: () =>
                new HttpError(
                    400,
                    'File content is longer than its declared size',
                    { legacyCode: 'bad_request' },
                ),
        };
    }
    if (storageBudget?.remaining === Infinity) return undefined;
    return storageBudget ?? { remaining: 0, overflow: storageLimitError };
};

/**
 * Takes the bytes a body of known length adds past its declared size out of the
 * owner's free storage, before any of it is uploaded.
 */
const drawKnownLength = (
    uploadBody: UploadPayload,
    declaredSize: number,
    storageBudget: UploadByteBudget | undefined,
): void => {
    if (uploadBody.contentLength === undefined) return;
    const extra = uploadBody.contentLength - declaredSize;
    if (extra <= 0) return;
    if (!storageBudget || extra > storageBudget.remaining) {
        throw storageLimitError();
    }
    storageBudget.remaining -= extra;
};

/** Bytes `metadata` takes up once stored. */
const metadataBytes = (metadata: FSEntryWriteInput['metadata']): number =>
    metadata === null || metadata === undefined
        ? 0
        : Buffer.byteLength(
              typeof metadata === 'string'
                  ? metadata
                  : JSON.stringify(metadata),
          );

/** `name` under `parentPath` as stored: no trimming or normalizing. */
const childPath = (parentPath: string, name: string): string =>
    parentPath === '/' ? `/${name}` : `${parentPath}/${name}`;

/**
 * The name is held by a differently named entry the database folds onto it (see
 * `entryNamesMatch`). That entry is never replaced or returned instead.
 */
const foldedNameConflict = (name: string): HttpError =>
    new HttpError(
        409,
        `An entry whose name conflicts with \`${name}\` already exists`,
        { legacyCode: 'conflict' },
    );

/**
 * `occupant`, found at `path`, is a different name the database folded. The
 * store resolves a stored path spelled otherwise through the parent chain.
 */
const holdsFoldedName = (occupant: FSEntry, path: string): boolean =>
    !entryNamesMatch(occupant.name, pathPosix.basename(path)) ||
    !entryNamesMatch(occupant.path, path);

/** `/<username>/AppData/<appUid>`: the directory an app's launch provisions. */
const isAppDataRootPath = (path: string): boolean => {
    const segments = path.split('/');
    // ASCII-case match only, same as MySQL's ci collation on this column.
    return (
        segments.length === 4 &&
        segments[2]?.toLowerCase() === 'appdata' &&
        segments[3] !== ''
    );
};

/** `/<username>/AppData`: the folder holding every app's root. */
const isAppDataFolderPath = (path: string): boolean => {
    const segments = path.split('/');
    return segments.length === 3 && segments[2]?.toLowerCase() === 'appdata';
};

/** Ends a subtree removal whose `proceed` check said to stop. */
class RemovalStopped extends Error {}

/** Background task that deletes what Empty Trash moved into a purge root. */
const PURGE_TASK = 'fs.purge';
/** Finishes a restore whose process stopped, or that could not write its row. */
export const RESTORE_TASK = 'fs.restore';
/** Counts earlier versions towards the owner their files were moved to. */
export const REASSIGN_VERSIONS_TASK = 'fs.reassignVersions';
/** Until then a replica can still have the versions as the former owner's. */
const TRIM_AFTER_MOVE_MS = 60_000;
/**
 * How long a purge waits for the request that queued it to finish moving
 * entries in. The request brings it forward when done; if it died, the purge
 * still runs and removes what did move. Longer than any move takes: a purge
 * that deletes the root mid-move cascades over what moves in after.
 */
const PURGE_HOLD_MS = 60 * 60_000;
/** Primary walks a removal may add for entries written while it ran. */
const REMOVAL_REWALKS = 3;
/** Thumbnail deletes in flight at once for a removal that emits no events. */
const THUMBNAIL_DISCARD_CONCURRENCY = 16;

/**
 * Some objects could not be deleted, so their entries were kept along with the
 * directories above them: a row is the only record of where its object is.
 */
const storageRemovalFailed = (kept: number) =>
    new HttpError(500, 'Some files could not be deleted', {
        legacyCode: 'internal_error',
        fields: { kept },
    });

/** Also recorded as the failure reason on a session refused for it. */
const UPLOAD_NOT_RECEIVED = 'Upload content was not received';
const uploadNotReceivedError = (): HttpError =>
    new HttpError(400, UPLOAD_NOT_RECEIVED, { legacyCode: 'bad_request' });

const metadataRecord = (
    metadata: string | null,
): Record<string, unknown> | null => {
    try {
        const parsed: unknown = JSON.parse(metadata || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
    } catch {
        return null;
    }
};

/** A row's metadata, describing other bytes of type `contentType`. */
const metadataForContent = (
    metadata: string | null,
    contentType: string | null,
): string | null => {
    const record = metadataRecord(metadata);
    if (!record) return metadata;
    const { contentType: _type, checksumSha256: _checksum, ...rest } = record;
    const updated = { ...rest, ...(contentType ? { contentType } : {}) };
    return Object.keys(updated).length > 0 ? JSON.stringify(updated) : null;
};

/** Whether two states of a row come from the same write of its content. */
const sameContentWrite = (a: FSEntry, b: FSEntry): boolean => {
    const [ofA, ofB] = [a, b].map(({ metadata }) => metadataRecord(metadata));
    return (
        a.size === b.size &&
        // Set by every write, and by little else.
        a.accessed === b.accessed &&
        ofA?.contentType === ofB?.contentType &&
        ofA?.checksumSha256 === ofB?.checksumSha256
    );
};

/** An overwrite whose file has left the path since it was found there. */
const uploadTargetMoved = ({
    expectedUid,
}: Pick<FSEntryCreateInput, 'expectedUid'>): HttpError =>
    expectedUid === undefined
        ? new HttpError(409, 'Upload target has moved', {
              legacyCode: 'conflict',
          })
        : unexpectedWriteTarget();

/**
 * Why an upload meant for one file may not replace what it holds: the upload
 * itself was not kept as a version, so neither would that be.
 */
const unkeptOverwrite = (
    { expectedUid }: Pick<FSEntryCreateInput, 'expectedUid'>,
    uploadedVersion: string | undefined,
): HttpError | null =>
    expectedUid === undefined || isKeptVersion(uploadedVersion)
        ? null
        : versionsUnavailable();

const moveIntoItselfError = (): HttpError =>
    new HttpError(400, 'Cannot move a directory into itself', {
        legacyCode: 'cannot_move_directory_into_itself',
    });

const unreachableDestinationError = (): HttpError =>
    new HttpError(
        409,
        'Destination folder is not reachable from its home folder',
        {
            legacyCode: 'conflict',
        },
    );

/** An ETag as an object store issues one: printable ASCII, quotes included. */
const PART_ETAG = /^[\x20-\x7e]{1,256}$/;

function assertUploadId(uploadId: unknown): asserts uploadId is string {
    if (typeof uploadId === 'string' && uploadId.length > 0) return;
    throw new HttpError(
        400,
        uploadId ? 'Invalid uploadId' : 'Missing uploadId',
        {
            legacyCode: 'bad_request',
        },
    );
}

/** A session refused for a missing object keeps giving that answer. */
const assertSessionCompletable = (session: PendingUploadSession): void => {
    if (session.status === 'pending') return;
    if (
        session.status === 'failed' &&
        session.failureReason === UPLOAD_NOT_RECEIVED
    ) {
        throw uploadNotReceivedError();
    }
    throw new HttpError(
        409,
        `Upload session is not pending (status=${session.status})`,
        { legacyCode: 'conflict' },
    );
};

/**
 * Active/settled bytes an owner has pending in signed uploads not yet
 * committed.
 */
type PendingUploadBytes = { activeBytes: number; settledBytes: number };

/**
 * Whose allowance a copy draws on, the override it is judged against, and the
 * bytes it holds there.
 */
type CopyAllowance = {
    ownerId: number;
    max: number | undefined;
    reserved: number;
};

/**
 * Object-store requests one batch completion keeps in flight. A batch holds up
 * to 500 items, and all of them at once queue behind the connection pool.
 */
export const BATCH_OBJECT_REQUEST_CONCURRENCY = 32;

/** Minimal shape `#probeBatchUploads` needs from a batch completion item. */
type BatchCompletionProbeItem = {
    session: PendingUploadSession;
    finalData: FSEntryCreateInput;
};

type UploadReservationClaim = {
    sessionId: string;
    path: string;
    /** Whose storage it draws on, where the caller has looked that up. */
    ownerId?: number;
    incomingSize: number;
    existingSize: number;
    expiresInSeconds: number;
};

/**
 * A session's reservation, or null for one with nothing to release (unmetered
 * owner, or predates lease tracking).
 */
const heldFromSession = (
    session: PendingUploadSession,
): HeldUploadReservation | null => {
    if (
        typeof session.reservationOwnerId !== 'number' ||
        typeof session.reservedBytes !== 'number'
    ) {
        return null;
    }
    return {
        ownerId: session.reservationOwnerId,
        sessionId: session.sessionId,
        bytes: session.reservedBytes,
    };
};

/**
 * An uploaded object about to get its row. `versionId` is what the bucket
 * called it: the upload, until it is copied onto a `liveKey`, then that copy.
 */
type UploadedEntry = {
    input: FSEntryCreateInput;
    liveKey?: string;
    versionId?: string;
};
/** An earlier version that is about to be on its file's own key, or is. */
type RestoredObject = {
    /** Marks that copy. Also the key of the staged one it is made from. */
    id: string;
    key: string;
    bucket: string;
    region: string;
    size: number;
    contentType: string | null;
    authorId: number | undefined;
};
/** A restored file's row, and the version that is live if it was changed. */
type DescribedRestore = {
    row: FSEntry;
    changed: boolean;
    versionId?: string;
};
/** What a HEAD said about an upload. No size when it failed or gave none. */
type LandedObject = Pick<ObjectHead, 'size' | 'versionId'>;
type MovingUpload = UploadedEntry & { liveKey: string };

/** One entry a copy makes: `source` copied into `parent` as `name`. */
type CopyItem = { source: FSEntry; parent: FSEntry; name: string };

interface WriteTargetResolutionInput {
    index: number;
    normalizedInput: NormalizedWriteInput;
}

interface WriteTargetResolutionResult {
    index: number;
    normalizedInput: NormalizedWriteInput;
    existingEntry: FSEntry | null;
    wasOverwrite: boolean;
}

interface SignedMultipartCleanupTarget {
    bucket: string;
    bucketRegion: string;
    objectKey: string;
    signedUploadResult: SignedUploadResult;
}

interface StartSignedWriteResult {
    response: SignedWriteResponse;
    createdDirectoryEntries: FSEntry[];
}

interface BatchStartSignedWriteResult {
    responses: SignedWriteResponse[];
    createdDirectoryEntries: FSEntry[];
}

export class FSService extends PuterService {
    /** Overridable so tests can reach the cap without filling it. */
    static MAX_PENDING_UPLOADS_PER_OWNER = MAX_PENDING_UPLOADS_PER_OWNER;
    /**
     * Rows a subtree walk (delete, copy) reads and handles at a time.
     * Overridable so tests can cross a page boundary.
     */
    static SUBTREE_PAGE_SIZE = 1000;
    /**
     * Directories one query of a subtree walk reads children for. Kept under
     * MySQL's `eq_range_index_dive_limit` (200), past which the planner sizes
     * the IN list from index statistics and may sort all of its children.
     * Overridable so tests can split a page of directories.
     */
    static SUBTREE_WALK_PARENTS = 100;
    /** Rows one page of `listDirectoryPages` reads. Overridable for tests. */
    static LISTING_PAGE_SIZE = 1000;

    declare protected stores: LayerInstances<typeof puterStores>;
    declare protected services: LayerInstances<typeof puterServices>;

    override onServerStart(): void {
        this.#registerPermissionRules();
        this.clients.event.on('app.uninstalled', async (_key, data) => {
            if (!data?.deleteData) return;
            void this.#removeUninstalledAppData(data.userId, data.appUid);
        });
        this.services.backgroundTasks.register(PURGE_TASK, {
            run: (payload, { signal }) =>
                this.#purge((payload as { rootUid: string }).rootUid, signal),
        });
        if (this.services.fileVersion.enabled) {
            this.services.backgroundTasks.register(RESTORE_TASK, {
                run: (payload, ctx) =>
                    this.#finishRestore(payload as RestoredObject, ctx),
            });
            this.services.backgroundTasks.register(REASSIGN_VERSIONS_TASK, {
                run: async (payload, { signal }) => {
                    const { ownerId, newOwnerId } = payload as {
                        ownerId: number;
                        newOwnerId: number;
                    };
                    await this.stores.fileVersion.releaseMoved(ownerId, signal);
                    await this.services.versionHistory.trimLater(
                        newOwnerId,
                        TRIM_AFTER_MOVE_MS,
                    );
                },
            });
        }
    }

    /**
     * FS-domain permission rules. App/site/user registrations live in their own
     * services (AppPermissionService, SubdomainPermissionService, AuthService).
     * Splitting by domain keeps the dependency surface narrow: each service
     * only pulls the stores it actually needs.
     *
     * The path rewriter relies on `FSEntryStore.getEntryByPath`'s Redis cache
     * (60s TTL), which the store invalidates, in every region, on each
     * rename/move/delete.
     */
    #registerPermissionRules(): void {
        const permissions = this.services.permission;
        const fsEntryStore = this.stores.fsEntry;

        // -- fs:/path:mode → fs:<uuid>:mode -----------------------------
        // Clients (puter.perms, requestPermission) emit path-based strings;
        // stored as-is they'd never match anything, so resolve to uuid up
        // front.
        permissions.registerRewriter({
            id: 'fs-path-to-uid',
            matches: (permission: string) =>
                parseFsPathPermission(permission) !== null,
            rewrite: async (permission: string): Promise<string> => {
                const parsed = parseFsPathPermission(permission);
                if (!parsed) return permission;
                const { hasManage, path, rest } = parsed;
                const entry = await fsEntryStore.getEntryByPath(path);
                if (!entry) {
                    throw new HttpError(404, `Entry not found: path=${path}`, {
                        legacyCode: 'subject_does_not_exist',
                    });
                }
                const joined = PermissionUtil.join('fs', entry.uuid, ...rest);
                return hasManage ? `${MANAGE_PERM_PREFIX}:${joined}` : joined;
            },
        });

        // The rules below see the same uid once per scan option; the scan's
        // memo keeps that to one entry lookup per scan.
        const entryFor = (
            uid: string,
            memo: Map<string, unknown> | undefined,
        ): Promise<FSEntry | null> => {
            const key = `fs-entry:${uid}`;
            const known = memo?.get(key) as Promise<FSEntry | null> | undefined;
            if (known) return known;
            const lookup = fsEntryStore.getEntryByUuid(uid);
            memo?.set(key, lookup);
            return lookup;
        };

        // -- is-owner --------------------------------------------------
        // For user actors, `fs:<uuid>:*` resolves iff the actor owns the
        // underlying entry. Without this, `check(user, fs:UUID:*)` can't
        // find a terminal and the `has_terminal` probe that #scanUserApp
        // does on the issuer-recurse comes back false, which kills
        // downstream app-under-user checks on user-owned files.
        permissions.registerImplicator({
            id: 'is-owner',
            shortcut: true,
            matches: (permission: string): boolean => {
                return (
                    permission.startsWith('fs:') ||
                    permission.startsWith(`${MANAGE_PERM_PREFIX}:fs:`) ||
                    permission.startsWith(
                        `${MANAGE_PERM_PREFIX}:${MANAGE_PERM_PREFIX}:fs:`,
                    )
                );
            },
            check: async ({ actor, permission, memo }): Promise<unknown> => {
                if (!isPlainUserActor(actor)) return undefined;
                if (!actor.user?.id) return undefined;

                const stripped = PermissionUtil.stripManageArms(permission);
                const parts = PermissionUtil.split(stripped);
                const uid = parts[1];
                if (!uid) return undefined;

                const entry = await entryFor(uid, memo);
                if (!entry) return undefined;
                if (entry.userId === actor.user.id) return {};
                return undefined;
            },
        });

        // -- manage-inherits-from-ancestor -----------------------------
        // `manage` on a directory covers what is inside it, the way `fs:*`
        // access already reaches descendants through the ancestor chain.
        // Without this the two are asymmetric: someone trusted to manage a
        // shared folder can re-share the folder itself but nothing in it, and
        // cannot even see who has access to a file within it.
        //
        // The whole chain is answered in one pass: split the path into its
        // ancestors, then look the corresponding grants up in bulk. Recursing a
        // level at a time would re-enter the permission scan once per level.
        const permissionStore = this.stores.permission;
        permissions.registerImplicator({
            id: 'manage-inherits-from-ancestor',
            shortcut: true,
            matches: (permission: string): boolean =>
                permission.startsWith(`${MANAGE_PERM_PREFIX}:fs:`),
            check: async ({ actor, permission, memo }): Promise<unknown> => {
                // Apps are bounded by their user through a separate path;
                // widening them here would let one outrun that bound.
                if (!isPlainUserActor(actor)) return undefined;
                if (!actor.user?.id) return undefined;

                const stripped = PermissionUtil.stripManageArms(permission);
                const uid = PermissionUtil.split(stripped)[1];
                if (!uid) return undefined;

                const entry = await entryFor(uid, memo);
                // Owning the entry is `is-owner`'s answer to give, and it runs
                // first — there is nothing to inherit on your own tree.
                if (!entry || entry.userId === actor.user.id) return undefined;

                const ancestors = (
                    await fsEntryStore.getAncestorChain(entry.path)
                ).slice(1);
                if (ancestors.length === 0) return undefined;
                const wanted = ancestors.map((ancestor) =>
                    fsEntryPermission(ancestor.uid, MANAGE_PERM_PREFIX),
                );

                // Read the stores rather than re-entering `scan`, which would
                // cost one recursive scan per ancestor. A `manage:fs:*` grant
                // reaches a user three ways — issued to them, group-issued, or
                // sitting in the flat view — and each store answers the whole
                // list at once.
                const [linked, group, flat] = await Promise.all([
                    permissionStore.readLinkedUserUserPerms(
                        actor.user.id,
                        wanted,
                    ),
                    permissionStore.readUserGroupPerms(actor.user.id, wanted),
                    permissionStore.getFlatUserPermsForRefs(
                        wanted.map((permission) => ({
                            holderUserId: actor.user!.id!,
                            permission,
                        })),
                    ),
                ]);
                if (linked.length > 0 || group.length > 0) return {};
                const { kept } = await permissionStore.withoutOrphanedFlatPerms(
                    flat.filter(({ value }) => !value.deleted),
                );
                return kept.length > 0 ? {} : undefined;
            },
        });

        // -- app-owns-appdata -----------------------------------------
        // Mirror of the ACLService short-circuit at ACLService.check:
        // an app-under-user actor implicitly holds fs:<uuid>:* on any
        // entry inside its own /<username>/AppData/<appUid> subtree.
        // ACL paths (fs.read etc.) already accept these via that
        // short-circuit, but permissionService.checkMany — used by
        // createAccessToken's issuer-subset gate — bypasses ACL, so
        // without this implicator an app can fs.read its appdata but
        // can't mint a token for the same fs:<uuid>:read it just read.
        permissions.registerImplicator({
            id: 'app-owns-appdata',
            shortcut: true,
            matches: (permission: string): boolean => {
                return (
                    permission.startsWith('fs:') ||
                    permission.startsWith(`${MANAGE_PERM_PREFIX}:fs:`) ||
                    permission.startsWith(
                        `${MANAGE_PERM_PREFIX}:${MANAGE_PERM_PREFIX}:fs:`,
                    )
                );
            },
            check: async ({ actor, permission, memo }): Promise<unknown> => {
                if (!isAppActor(actor)) return undefined;
                const username = actor.user?.username;
                const appUid = actor.effectiveApp!.uid;
                if (!username || !appUid) return undefined;

                const stripped = PermissionUtil.stripManageArms(permission);
                const uid = PermissionUtil.split(stripped)[1];
                if (!uid) return undefined;

                const entry = await entryFor(uid, memo);
                if (!entry) return undefined;

                const root = appDataRootPath(username, appUid);
                if (entry.path === root || entry.path.startsWith(`${root}/`)) {
                    return {};
                }

                // Another app's AppData, reachable once the user grants it.
                // Same entry lookup, so this costs nothing extra.
                const targetAppUid = foreignAppDataOwner(
                    entry.path,
                    username,
                    appUid,
                );
                if (!targetAppUid) return undefined;
                const mode = PermissionUtil.split(stripped)[2];
                const cls =
                    APP_DATA_FS_MODE_CLASSES[
                        mode as keyof typeof APP_DATA_FS_MODE_CLASSES
                    ];
                if (!cls) return undefined;
                const target = await this.stores.app.getByUid(targetAppUid);
                if (!target || !appDataSharingAllowed(target)) return undefined;
                const granted = await permissions.check(
                    actor,
                    appDataPermission(targetAppUid, 'fs', cls),
                );
                return granted ? {} : undefined;
            },
        });

        // -- fs-access-levels exploder ----------------------------------
        // `fs:UUID:see` implies `[list, read, write, manage:fs:UUID]`.
        // ACLService.check already expands the same-family chain
        // (see→list→read→write) via MODES_ABOVE, but the `manage:fs:UUID`
        // arm only shows up here — without it, a grant of `fs:UUID:write`
        // can't satisfy a direct `scan(actor, 'manage:fs:UUID')`.
        const FS_MODE_RULES: Record<string, string[]> = {
            see: ['list', 'read', 'write'],
            list: ['read', 'write'],
            read: ['write'],
            // Widens to nothing, but still emits the manage arm.
            write: [],
        };
        permissions.registerExploder({
            id: 'fs-access-levels',
            matches: (permission: string) => {
                return (
                    permission.startsWith('fs:') &&
                    PermissionUtil.split(permission).length >= 3
                );
            },
            explode: async ({ permission }) => {
                const out = [permission];
                const [fsPrefix, fileId, specifiedMode, ...rest] =
                    PermissionUtil.split(permission);
                const widerModes = FS_MODE_RULES[specifiedMode];
                if (widerModes) {
                    for (const mode of widerModes) {
                        out.push(
                            PermissionUtil.join(
                                fsPrefix,
                                fileId,
                                mode,
                                ...rest,
                            ),
                        );
                    }
                    out.push(
                        PermissionUtil.join(
                            MANAGE_PERM_PREFIX,
                            fsPrefix,
                            fileId,
                        ),
                    );
                }
                return out;
            },
        });
    }

    // Unlike the controllers, this layer refuses `~` rather than expanding it:
    // the actor's username is a request-scoped fact the write path shouldn't
    // reach for.
    #normalizePath(path: string): string {
        if (typeof path === 'string' && isTildePath(path.trim())) {
            throw new HttpError(
                400,
                'Home path must be resolved before write',
                { legacyCode: 'bad_request' },
            );
        }
        return normalizeAbsolutePath(path);
    }

    #resolveBucket(): string {
        const bucket = this.config.s3_bucket ?? 'puter-local';
        if (typeof bucket !== 'string' || bucket.length === 0) {
            throw new HttpError(500, 'Missing S3 bucket configuration', {
                legacyCode: 'internal_error',
            });
        }
        return bucket;
    }

    #resolveBucketRegion(): string {
        const bucketRegion =
            this.config.s3_region ?? this.config.region ?? 'us-west-2';

        if (typeof bucketRegion !== 'string' || bucketRegion.length === 0) {
            throw new HttpError(500, 'Missing S3 region configuration', {
                legacyCode: 'internal_error',
            });
        }

        return bucketRegion;
    }

    /**
     * Where a write's bytes should land. A home region this deployment knows
     * about names its own bucket; anything else — an unmapped region, a
     * single-node deployment, no hint at all — falls back to this server's own
     * bucket, because placement is an optimisation and storing the bytes is
     * not.
     */
    #resolvePlacement(homeRegion?: string): {
        bucket: string;
        bucketRegion: string;
    } {
        const place = homeRegion
            ? this.config.servers?.[homeRegion]
            : undefined;
        if (homeRegion && !place) {
            console.warn(
                `[fs] no storage configured for region '${homeRegion}'; using this server's bucket`,
            );
        }
        return (
            place ?? {
                bucket: this.#resolveBucket(),
                bucketRegion: this.#resolveBucketRegion(),
            }
        );
    }

    #normalizeWriteInput(
        userId: number,
        metadata: FSEntryWriteInput,
        homeRegion?: string,
    ): NormalizedWriteInput {
        const normalizedPath = this.#normalizePath(metadata.path);
        if (normalizedPath === '/') {
            throw new HttpError(400, 'Cannot write to root path', {
                legacyCode: 'cannot_write_to_root',
            });
        }

        const size = asNumber(metadata.size);
        if (!Number.isFinite(size) || size < 0) {
            throw new HttpError(400, 'Invalid file size', {
                legacyCode: 'bad_request',
            });
        }

        const { expectedUid } = metadata;
        if (
            expectedUid !== undefined &&
            (typeof expectedUid !== 'string' || !expectedUid)
        ) {
            throw new HttpError(400, 'Invalid `expectedUid`', {
                legacyCode: 'bad_request',
            });
        }

        const metadataRecord = metadata as unknown as Record<string, unknown>;
        const dedupeName = Boolean(
            metadata.dedupeName ?? metadataRecord.dedupe_name,
        );

        return {
            userId,
            path: normalizedPath,
            size,
            contentType: metadata.contentType ?? DEFAULT_CONTENT_TYPE,
            checksumSha256: metadata.checksumSha256,
            metadata: this.#writableMetadata(metadata.metadata),
            thumbnail: metadata.thumbnail,
            associatedAppId: metadata.associatedAppId,
            overwrite: Boolean(metadata.overwrite),
            expectedUid,
            dedupeName,
            createMissingParents: Boolean(metadata.createMissingParents),
            immutable: Boolean(metadata.immutable),
            isPublic: metadata.isPublic,
            multipartPartSize: metadata.multipartPartSize,
            ...this.#resolvePlacement(homeRegion),
        };
    }

    /** Sanitized metadata for a write, refused when it is too large. */
    #writableMetadata(
        metadata: FSEntryWriteInput['metadata'],
    ): FSEntryWriteInput['metadata'] {
        const sanitized = this.#sanitizeClientMetadata(metadata);
        if (metadataBytes(sanitized) > MAX_ENTRY_METADATA_BYTES) {
            throw new HttpError(
                400,
                `File metadata is limited to ${MAX_ENTRY_METADATA_BYTES} bytes`,
                { legacyCode: 'bad_request' },
            );
        }
        return sanitized;
    }

    #sanitizeClientMetadata(
        metadata: FSEntryWriteInput['metadata'],
    ): FSEntryWriteInput['metadata'] {
        if (metadata === null || metadata === undefined) {
            return metadata;
        }
        if (typeof metadata === 'string') {
            let parsed: unknown;
            try {
                parsed = JSON.parse(metadata);
            } catch {
                return metadata;
            }
            if (
                !parsed ||
                typeof parsed !== 'object' ||
                Array.isArray(parsed)
            ) {
                return metadata;
            }
            return JSON.stringify(
                this.#sanitizeClientMetadataRecord(
                    parsed as Record<string, unknown>,
                ),
            );
        }
        if (typeof metadata === 'object' && !Array.isArray(metadata)) {
            return this.#sanitizeClientMetadataRecord(
                metadata as Record<string, unknown>,
            );
        }
        return metadata;
    }

    /** An entry's metadata for its copy: sanitized, or null when too large. */
    #copiedMetadata(metadata: string | null): string | null {
        const sanitized = this.#sanitizeClientMetadata(metadata) as
            | string
            | null;
        return metadataBytes(sanitized) > MAX_ENTRY_METADATA_BYTES
            ? null
            : sanitized;
    }

    // Nothing legitimate sets trash keys through a write — the GUI only ever
    // sends them via move's `new_metadata` — so drop them for every caller
    // with an actor; only a no-actor internal call is trusted to carry them.
    #sanitizeClientMetadataRecord(
        record: Record<string, unknown>,
    ): Record<string, unknown> {
        const cleaned = this.#stripReservedMetadataKeys(record);
        const actor = Context.get('actor') as Actor | undefined;
        if (!actor) return cleaned;
        for (const key of CLIENT_TRASH_METADATA_KEYS) {
            delete cleaned[key];
        }
        return cleaned;
    }

    #stripReservedMetadataKeys(
        record: Record<string, unknown>,
    ): Record<string, unknown> {
        const cleaned: Record<string, unknown> = { ...record };
        for (const key of RESERVED_METADATA_KEYS) {
            delete cleaned[key];
        }
        return cleaned;
    }

    async #findDedupedPath(
        targetPath: string,
        isReserved: (path: string) => boolean,
        loadExistingEntry: (path: string) => Promise<FSEntry | null>,
    ): Promise<string> {
        const parentPath = pathPosix.dirname(targetPath);
        const extension = pathPosix.extname(targetPath);
        const fileName = pathPosix.basename(targetPath, extension);

        for (let suffix = 1; suffix < 100_000; suffix++) {
            const dedupedPath = pathPosix.join(
                parentPath,
                `${fileName} (${suffix})${extension}`,
            );
            if (isReserved(dedupedPath)) {
                continue;
            }
            const existingEntry = await loadExistingEntry(dedupedPath);
            if (!existingEntry) {
                return dedupedPath;
            }
        }

        throw new HttpError(409, 'Unable to resolve deduped file path', {
            legacyCode: 'conflict',
        });
    }

    /**
     * `pendingDirectoryPaths` are directories the caller will create before
     * these files land; a target collides with them as with an existing one.
     */
    async #resolveWriteTargets(
        userId: number,
        inputs: WriteTargetResolutionInput[],
        pendingDirectoryPaths: ReadonlySet<string> = new Set(),
    ): Promise<WriteTargetResolutionResult[]> {
        const reservedPaths = new Set<string>();
        const existingEntryCache = new Map<string, Promise<FSEntry | null>>();
        const initialPaths = Array.from(
            new Set(inputs.map((input) => input.normalizedInput.path)),
        );
        await this.#assertCreatesNoForeignAppData(...initialPaths);
        const initialEntries =
            await this.stores.fsEntry.getEntriesByPathsForUser(
                userId,
                initialPaths,
                {
                    useTryHardRead: true,
                    skipCache: true,
                    // ACL has already gated the write — collision detection
                    // must see entries in shared folders the writer was
                    // granted access to, even when those live outside the
                    // writer's own namespace.
                    crossNamespace: true,
                    foldedNames: true,
                },
            );
        for (let index = 0; index < initialPaths.length; index++) {
            const path = initialPaths[index];
            if (!path) {
                continue;
            }
            existingEntryCache.set(
                path,
                Promise.resolve(initialEntries[index] ?? null),
            );
        }

        const loadExistingEntry = async (
            path: string,
        ): Promise<FSEntry | null> => {
            const cachedPromise = existingEntryCache.get(path);
            if (cachedPromise) {
                return await cachedPromise;
            }

            const readPromise = this.stores.fsEntry.getEntryByPath(path, {
                useTryHardRead: true,
                skipCache: true,
                foldedNames: true,
            });
            existingEntryCache.set(path, readPromise);
            return await readPromise;
        };

        const versioned = new Map<string, Promise<unknown>>();
        const assertVersioned = ({ userId, bucket, bucketRegion }: FSEntry) => {
            const key = JSON.stringify([userId, bucket, bucketRegion]);
            const asked =
                versioned.get(key) ??
                this.services.fileVersion.assertVersioned(
                    { userId, bucket, bucketRegion },
                    { toWrite: true },
                );
            versioned.set(key, asked);
            return asked;
        };

        const results: WriteTargetResolutionResult[] = [];
        const overwrittenUids = new Set<string>();
        for (const input of inputs) {
            let normalizedInput = input.normalizedInput;
            let existingEntry = await loadExistingEntry(normalizedInput.path);
            if (normalizedInput.expectedUid !== undefined) {
                // Versions have to be on for the account asking and the
                // file's owner.
                assertFileLibraryEnabled(
                    this.config,
                    'versions',
                    actingUserId() ?? userId,
                );
                if (
                    !existingEntry ||
                    existingEntry.uuid !== normalizedInput.expectedUid
                ) {
                    throw unexpectedWriteTarget();
                }
                assertFileLibraryEnabled(
                    this.config,
                    'versions',
                    existingEntry.userId,
                );
                await assertVersioned(existingEntry);
                // It is this file or none, so no other name will do.
                normalizedInput = { ...normalizedInput, dedupeName: false };
            }
            if (
                existingEntry &&
                holdsFoldedName(existingEntry, normalizedInput.path)
            ) {
                if (normalizedInput.overwrite && !normalizedInput.dedupeName) {
                    throw foldedNameConflict(
                        pathPosix.basename(normalizedInput.path),
                    );
                }
                normalizedInput = { ...normalizedInput, overwrite: false };
            }
            const pathReservedInBatch = reservedPaths.has(normalizedInput.path);
            let pendingDirectory =
                !existingEntry &&
                pendingDirectoryPaths.has(normalizedInput.path);

            if (pathReservedInBatch || existingEntry || pendingDirectory) {
                if (normalizedInput.overwrite) {
                    if (pathReservedInBatch) {
                        throw new HttpError(
                            409,
                            `Batch contains duplicate target path: ${pathPosix.basename(normalizedInput.path)}`,
                            { legacyCode: 'conflict' },
                        );
                    }
                } else if (normalizedInput.dedupeName) {
                    const dedupedPath = await this.#findDedupedPath(
                        normalizedInput.path,
                        (path) =>
                            reservedPaths.has(path) ||
                            pendingDirectoryPaths.has(path),
                        loadExistingEntry,
                    );
                    normalizedInput = {
                        ...normalizedInput,
                        path: dedupedPath,
                    };
                    existingEntry = await loadExistingEntry(dedupedPath);
                    pendingDirectory = false;
                } else if (pathReservedInBatch) {
                    throw new HttpError(
                        409,
                        `Batch contains duplicate target path: ${pathPosix.basename(normalizedInput.path)}`,
                        { legacyCode: 'conflict' },
                    );
                }
            }

            if (pendingDirectory || existingEntry?.isDir) {
                throw new HttpError(
                    409,
                    'Cannot overwrite an existing directory',
                    { legacyCode: 'cannot_overwrite_a_directory' },
                );
            }
            if (existingEntry && !normalizedInput.overwrite) {
                // v1 wire contract: clients (the GUI's save dialogs among
                // them) key on `item_with_same_name_exists` + `entry_name`
                // to offer an overwrite prompt, naming the entry they show.
                throw new HttpError(
                    409,
                    'A file already exists at this path and overwrite was not requested',
                    {
                        legacyCode: 'item_with_same_name_exists',
                        fields: {
                            entry_name: holdsFoldedName(
                                existingEntry,
                                normalizedInput.path,
                            )
                                ? existingEntry.name
                                : pathPosix.basename(normalizedInput.path),
                        },
                    },
                );
            }

            // Two spellings of one folder reach the same file; refused before
            // either upload lands on its object.
            if (existingEntry) {
                if (overwrittenUids.has(existingEntry.uuid)) {
                    throw new HttpError(
                        409,
                        `Batch contains duplicate target path: ${existingEntry.name}`,
                        { legacyCode: 'conflict' },
                    );
                }
                overwrittenUids.add(existingEntry.uuid);
            }

            // An overwrite's bytes end up under the entry's uuid, so they
            // must land in the bucket the entry already lives in —
            // resolved the same way reads resolve it. Uploading to this
            // server's bucket instead would repoint the row and strand the
            // old object in the old bucket: a storage leak, and the replaced
            // content survives there unreferenced.
            if (existingEntry?.bucket) {
                normalizedInput = {
                    ...normalizedInput,
                    bucket: this.stores.s3Object.resolveBucket(
                        existingEntry.bucket,
                    ),
                    bucketRegion: this.stores.s3Object.resolveRegion(
                        existingEntry.bucketRegion,
                    ),
                };
            }

            reservedPaths.add(normalizedInput.path);
            results.push({
                index: input.index,
                normalizedInput,
                existingEntry,
                wasOverwrite: Boolean(existingEntry),
            });
        }

        return results;
    }

    #toCreateInput(
        normalizedInput: NormalizedWriteInput,
        objectKey: string,
    ): FSEntryCreateInput {
        return {
            userId: normalizedInput.userId,
            uuid: objectKey,
            path: normalizedInput.path,
            size: normalizedInput.size,
            contentType: normalizedInput.contentType,
            checksumSha256: normalizedInput.checksumSha256,
            metadata: normalizedInput.metadata,
            thumbnail: normalizedInput.thumbnail,
            associatedAppId: normalizedInput.associatedAppId,
            overwrite: normalizedInput.overwrite,
            ...(normalizedInput.expectedUid !== undefined
                ? { expectedUid: normalizedInput.expectedUid }
                : {}),
            createMissingParents: normalizedInput.createMissingParents,
            immutable: normalizedInput.immutable,
            isPublic: normalizedInput.isPublic,
            multipartPartSize: normalizedInput.multipartPartSize,
            bucket: normalizedInput.bucket,
            bucketRegion: normalizedInput.bucketRegion,
        };
    }

    #determineUploadMode(
        requestUploadMode: UploadMode | 'auto' | undefined,
        size: number,
    ): UploadMode {
        const maxSingleUploadSize =
            this.stores.s3Object.getMaxSingleUploadSize();
        // An empty object has no part to carry it, so a multipart request
        // here can only be an attempt at a part URL bound to no bytes.
        if (size <= 0) {
            return 'single';
        }
        if (requestUploadMode === 'multipart') {
            return 'multipart';
        }
        if (requestUploadMode === 'single') {
            return size > maxSingleUploadSize ? 'multipart' : 'single';
        }
        return size > maxSingleUploadSize ? 'multipart' : 'single';
    }

    #resolveStorageMax(
        allowanceMax: number,
        storageAllowanceMaxOverride?: number,
    ): number {
        if (allowanceMax === UNLIMITED_STORAGE_ALLOWANCE) {
            return allowanceMax;
        }
        if (storageAllowanceMaxOverride === undefined) {
            return allowanceMax;
        }
        if (
            !Number.isFinite(storageAllowanceMaxOverride) ||
            storageAllowanceMaxOverride < 0
        ) {
            return allowanceMax;
        }
        return Math.max(allowanceMax, storageAllowanceMaxOverride);
    }

    /**
     * The allowance override to apply when charging `owner` for a write the
     * acting user performs. The controller reads the override off the ACTING
     * user's row, so it may only widen that same user's cap — a write into a
     * tree someone else owns is judged against the owner's own allowance, or a
     * recipient on a large plan could fill an owner's account past its limit.
     * The unlimited sentinel passes through: it is server-authored (never
     * derived from a user row) and means "don't meter this write".
     */
    #allowanceOverrideFor(
        owner: number,
        actingUserId: number,
        override?: number,
    ): number | undefined {
        if (override === UNLIMITED_STORAGE_ALLOWANCE) return override;
        return owner === actingUserId ? override : undefined;
    }

    /**
     * Whose allowance a write to `path` draws on — the owner of the tree it
     * lands in, which is not the writer when the folder was shared with them.
     */
    async #storageOwnerOf(path: string, actingUserId: number): Promise<number> {
        const owners = await this.#storageOwnersOf([path], actingUserId);
        return owners.get(path) ?? actingUserId;
    }

    /**
     * As above, for a batch. Every item under one home resolves to the same
     * owner, so the distinct homes are read in a single query rather than one
     * lookup per item.
     */
    async #storageOwnersOf(
        paths: string[],
        actingUserId: number,
    ): Promise<Map<string, number>> {
        const homeOf = new Map<string, string>();
        for (const path of paths) {
            homeOf.set(
                path,
                `/${this.#normalizePath(path).split('/')[1] ?? ''}`,
            );
        }
        const homes = [...new Set(homeOf.values())].filter(
            (home) => home !== '/',
        );
        const entries = await this.stores.fsEntry.getEntriesByPaths(homes);
        return new Map(
            paths.map((path) => [
                path,
                entries.get(homeOf.get(path) as string)?.userId ?? actingUserId,
            ]),
        );
    }

    /**
     * The shared allowance check: usage plus pending bytes against the max,
     * from a replica. Only settled bytes can make this stricter than a plain
     * replica check, so only then is the primary consulted. Returns the bytes
     * still free after `delta` (Infinity when no limit applies) and throws the
     * existing 413 when `delta` doesn't fit.
     */
    async #checkStorageAllowance(
        userId: number,
        delta: number,
        storageAllowanceMaxOverride?: number,
        pending?: PendingUploadBytes,
    ): Promise<number> {
        // Skip the allowance lookup entirely for unmetered writes — it costs
        // a query plus a quota-bonus round trip whose answer can't matter.
        if (storageAllowanceMaxOverride === UNLIMITED_STORAGE_ALLOWANCE) {
            return Infinity;
        }

        const [fast, resolvedPending] = await Promise.all([
            this.stores.fsEntry.getUserStorageAllowance(userId),
            pending ?? this.stores.uploadReservation.outstanding(userId),
        ]);
        const fastMax = this.#resolveStorageMax(
            fast.max,
            storageAllowanceMaxOverride,
        );
        if (fastMax === UNLIMITED_STORAGE_ALLOWANCE) {
            return Infinity;
        }

        const { activeBytes, settledBytes } = resolvedPending;
        const fastProjected = fast.curr + activeBytes + settledBytes + delta;
        if (!(fastProjected > fastMax)) {
            // Settled bytes are usually in the usage read here already.
            return fastMax - fastProjected + settledBytes;
        }
        if (settledBytes === 0) {
            throw storageLimitError();
        }

        const exact = await this.stores.fsEntry.getUserStorageAllowance(
            userId,
            { consistentRead: true },
        );
        const exactMax = this.#resolveStorageMax(
            exact.max,
            storageAllowanceMaxOverride,
        );
        if (exactMax === UNLIMITED_STORAGE_ALLOWANCE) {
            return Infinity;
        }
        const exactProjected = exact.curr + activeBytes + delta;
        if (!(exactProjected > exactMax)) {
            return exactMax - exactProjected;
        }

        throw storageLimitError();
    }

    /** Returns the bytes still free once `incomingSize` is stored. */
    async #assertStorageAllowance(
        userId: number,
        incomingSize: number,
        existingSize = 0,
        storageAllowanceMaxOverride?: number,
        pending?: PendingUploadBytes,
    ): Promise<number> {
        return this.#checkStorageAllowance(
            userId,
            incomingSize - existingSize,
            storageAllowanceMaxOverride,
            pending,
        );
    }

    /**
     * Same check for a batch's combined delta. Returns the bytes still free
     * after it, Infinity when no limit applies.
     */
    async #assertStorageAllowanceForBatch(
        userId: number,
        sizeChanges: Array<{ incomingSize: number; existingSize: number }>,
        storageAllowanceMaxOverride?: number,
        pending?: PendingUploadBytes,
    ): Promise<number> {
        if (sizeChanges.length === 0) {
            return Infinity;
        }

        const delta = sizeChanges.reduce(
            (total, sizeChange) =>
                total - sizeChange.existingSize + sizeChange.incomingSize,
            0,
        );
        return this.#checkStorageAllowance(
            userId,
            delta,
            storageAllowanceMaxOverride,
            pending,
        );
    }

    /**
     * Reserve storage for a batch of about-to-be-stored files, one owner at a
     * time so each owner's leases serialize through its own cache key rather
     * than racing on separate reads. Returns every lease actually taken, so the
     * caller can settle or release them later, and the bytes each owner has
     * left; on any failure, everything taken so far is released before the
     * error propagates.
     */
    async #reserveUploadStorage(
        actingUserId: number,
        claims: UploadReservationClaim[],
        storageAllowanceMax?: number,
    ): Promise<{
        held: HeldUploadReservation[];
        headroomByOwner: Map<number, number>;
    }> {
        const held: HeldUploadReservation[] = [];
        const headroomByOwner = new Map<number, number>();
        if (claims.length === 0) {
            return { held, headroomByOwner };
        }

        const owners = await this.#storageOwnersOf(
            claims
                .filter((claim) => claim.ownerId === undefined)
                .map((claim) => claim.path),
            actingUserId,
        );
        const claimsByOwner = new Map<number, UploadReservationClaim[]>();
        for (const claim of claims) {
            const owner =
                claim.ownerId ?? owners.get(claim.path) ?? actingUserId;
            const ownerClaims = claimsByOwner.get(owner) ?? [];
            ownerClaims.push(claim);
            claimsByOwner.set(owner, ownerClaims);
        }

        try {
            for (const [owner, ownerClaims] of claimsByOwner) {
                const override = this.#allowanceOverrideFor(
                    owner,
                    actingUserId,
                    storageAllowanceMax,
                );
                if (override === UNLIMITED_STORAGE_ALLOWANCE) {
                    headroomByOwner.set(owner, Infinity);
                    continue;
                }

                const now = Date.now();
                const leases = ownerClaims.map((claim) => ({
                    sessionId: claim.sessionId,
                    bytes: toUploadReservationBytes(
                        claim.incomingSize,
                        claim.existingSize,
                    ),
                    deadline:
                        now +
                        clampSignedUploadExpirySeconds(claim.expiresInSeconds) *
                            1000 +
                        UPLOAD_RESERVATION_GRACE_MS,
                }));

                const taken = await this.stores.uploadReservation.take(
                    owner,
                    leases,
                    FSService.MAX_PENDING_UPLOADS_PER_OWNER,
                );
                if (taken && !taken.added) {
                    throw new HttpError(429, 'Too many uploads in progress', {
                        legacyCode: 'too_many_requests',
                    });
                }

                // `taken === null` means the cache couldn't be reached —
                // nothing was actually leased, so there is nothing to hold or
                // release, and pending is treated as zero for this owner.
                const ownerHeld = taken
                    ? leases.map((lease) => ({
                          ownerId: owner,
                          sessionId: lease.sessionId,
                          bytes: lease.bytes,
                      }))
                    : [];
                const heldFromIndex = held.length;
                held.push(...ownerHeld);

                const ownBytes = leases.reduce(
                    (sum, lease) => sum + lease.bytes,
                    0,
                );
                const pending: PendingUploadBytes = taken
                    ? {
                          activeBytes: Math.max(
                              0,
                              taken.activeBytes - ownBytes,
                          ),
                          settledBytes: taken.settledBytes,
                      }
                    : { activeBytes: 0, settledBytes: 0 };

                const headroom = await this.#assertStorageAllowanceForBatch(
                    owner,
                    ownerClaims.map((claim) => ({
                        incomingSize: claim.incomingSize,
                        existingSize: claim.existingSize,
                    })),
                    override,
                    pending,
                );
                headroomByOwner.set(owner, headroom);
                if (headroom === Infinity && ownerHeld.length > 0) {
                    // Nothing to guard for this owner — give the leases back
                    // rather than holding bytes no check will ever read.
                    await this.stores.uploadReservation.release(
                        owner,
                        ownerHeld,
                    );
                    held.splice(heldFromIndex, ownerHeld.length);
                }
            }
        } catch (error) {
            await this.#releaseUploadReservations(held);
            throw error;
        }

        return { held, headroomByOwner };
    }

    #groupReservationsByOwner(
        items: HeldUploadReservation[],
    ): Map<number, { sessionId: string; bytes: number }[]> {
        const byOwner = new Map<
            number,
            { sessionId: string; bytes: number }[]
        >();
        for (const item of items) {
            const list = byOwner.get(item.ownerId) ?? [];
            list.push({ sessionId: item.sessionId, bytes: item.bytes });
            byOwner.set(item.ownerId, list);
        }
        return byOwner;
    }

    async #releaseUploadReservations(
        items: HeldUploadReservation[],
    ): Promise<void> {
        if (items.length === 0) return;
        await Promise.all(
            [...this.#groupReservationsByOwner(items)].map(([owner, list]) =>
                this.stores.uploadReservation.release(owner, list),
            ),
        );
    }

    async #settleUploadReservations(
        items: HeldUploadReservation[],
    ): Promise<void> {
        if (items.length === 0) return;
        await Promise.all(
            [...this.#groupReservationsByOwner(items)].map(([owner, list]) =>
                this.stores.uploadReservation.settle(
                    owner,
                    list,
                    UPLOAD_RESERVATION_SETTLE_MS,
                ),
            ),
        );
    }

    async #releaseSessionUploadReservations(
        sessions: PendingUploadSession[],
    ): Promise<void> {
        await this.#releaseUploadReservations(
            sessions
                .map(heldFromSession)
                .filter((item): item is HeldUploadReservation => item !== null),
        );
    }

    async #settleSessionUploadReservations(
        sessions: PendingUploadSession[],
    ): Promise<void> {
        await this.#settleUploadReservations(
            sessions
                .map(heldFromSession)
                .filter((item): item is HeldUploadReservation => item !== null),
        );
    }

    // Bytes an entry accounts for in the owner's usage: a directory's own row
    // has a null size, so its cost is the sum over its subtree.
    async #entryStorageSize(entry: FSEntry): Promise<number> {
        if (entry.isDir) {
            return this.stores.fsEntry.getSubtreeSize(entry.userId, entry.path);
        }
        return entry.size ?? 0;
    }

    /**
     * As above, with the earlier versions that go wherever the entry does, as
     * `accountId` is or would be charged for them.
     */
    async #entryStorageSizeWithVersions(
        entry: FSEntry,
        accountId: number,
    ): Promise<number> {
        const [size, earlier] = await Promise.all([
            this.#entryStorageSize(entry),
            fileLibraryFor(this.config, accountId).versions
                ? this.stores.fsEntry.getSubtreeEarlierBytes(
                      entry.userId,
                      entry.path,
                  )
                : 0,
        ]);
        return size + earlier;
    }

    /**
     * The bytes writing over each of `entries` takes off its owner's usage:
     * where what it holds is kept as an earlier version, those of a version
     * that is deleted for it.
     */
    async #freedByOverwrites(
        entries: Array<FSEntry | null | undefined>,
    ): Promise<number[]> {
        const kept = await this.services.fileVersion.freedWhereKept(
            entries.filter((entry) => !!entry),
        );
        return entries.map((entry) =>
            entry ? (kept.get(entry.uuid) ?? entry.size ?? 0) : 0,
        );
    }

    #toErrorMessage(error: unknown): string {
        if (error instanceof Error) {
            return error.message;
        }
        return 'Unknown error';
    }

    #toError(error: unknown, fallbackMessage: string): Error {
        if (error instanceof Error) {
            return error;
        }
        return new Error(fallbackMessage);
    }

    #toMultipartParts(
        parts: unknown,
        partCount: number | null,
    ): MultipartCompletePart[] {
        if (!parts) {
            return [];
        }
        const invalid = () =>
            new HttpError(400, 'Invalid parts', { legacyCode: 'bad_request' });
        if (!Array.isArray(parts)) {
            throw invalid();
        }
        const seen = new Set<number>();
        return parts.map((part: Partial<MultipartCompletePart> | null) => {
            const partNumber = asNumber(part?.partNumber);
            const etag = part?.etag;
            if (
                !Number.isInteger(partNumber) ||
                partNumber <= 0 ||
                (partCount !== null && partNumber > partCount) ||
                seen.has(partNumber) ||
                typeof etag !== 'string' ||
                !PART_ETAG.test(etag)
            ) {
                throw invalid();
            }
            seen.add(partNumber);
            return { partNumber, etag };
        });
    }

    /** The part list a completion was given, which must hold every part. */
    #requireEveryPart(
        session: PendingUploadSession,
        parts: unknown,
    ): MultipartCompletePart[] {
        const completeParts = this.#toMultipartParts(
            parts,
            session.multipartPartCount,
        );
        if (completeParts.length === 0) {
            throw new HttpError(
                400,
                'Multipart upload completion requires parts',
                { legacyCode: 'bad_request' },
            );
        }
        // The store would join whichever parts it is given.
        if (
            session.multipartPartCount !== null &&
            completeParts.length !== session.multipartPartCount
        ) {
            throw new HttpError(
                400,
                'Multipart upload completion requires every part',
                { legacyCode: 'bad_request' },
            );
        }
        return completeParts;
    }

    async #completeMultipartObject(
        session: PendingUploadSession,
        createInput: FSEntryCreateInput,
        parts: unknown,
    ): Promise<string | undefined> {
        if (!session.multipartUploadId) {
            throw new HttpError(
                400,
                'Multipart upload id missing from session',
                { legacyCode: 'bad_request' },
            );
        }

        const completeParts = this.#requireEveryPart(session, parts);

        try {
            return await this.stores.s3Object.completeMultipartUpload(
                {
                    bucket:
                        session.bucket ??
                        createInput.bucket ??
                        this.#resolveBucket(),
                    objectKey: session.objectKey,
                    multipartUploadId: session.multipartUploadId,
                    parts: completeParts,
                },
                session.bucketRegion ??
                    createInput.bucketRegion ??
                    this.#resolveBucketRegion(),
            );
        } catch (error) {
            if (!isRejectedPartsError(error)) {
                throw error;
            }
            throw new HttpError(
                400,
                'Multipart upload parts were not accepted',
                { legacyCode: 'bad_request' },
            );
        }
    }

    #parseSessionMetadata(session: PendingUploadSession): FSEntryCreateInput {
        if (!session.metadataJson) {
            throw new HttpError(500, 'Upload session metadata is missing', {
                legacyCode: 'internal_error',
            });
        }

        const parsedMetadata = JSON.parse(
            session.metadataJson,
        ) as FSEntryCreateInput;
        return {
            ...parsedMetadata,
            userId: session.userId,
            uuid: session.overwriteTargetUid ?? session.objectKey,
            path: session.targetPath,
            size: session.size,
            contentType: session.contentType,
            checksumSha256: session.checksumSha256 ?? undefined,
            bucket:
                session.bucket ??
                parsedMetadata.bucket ??
                this.#resolveBucket(),
            bucketRegion:
                session.bucketRegion ??
                parsedMetadata.bucketRegion ??
                this.#resolveBucketRegion(),
            overwrite: Boolean(session.overwriteTargetUid),
            replaceOnly: Boolean(session.overwriteTargetUid),
        };
    }

    #isBinaryPayload(value: unknown): value is BinaryPayload {
        return Boolean(
            value &&
            typeof value === 'object' &&
            'base64' in value &&
            typeof (value as BinaryPayload).base64 === 'string',
        );
    }

    #isNodeStream(value: unknown): value is Readable {
        return Boolean(
            value &&
            typeof value === 'object' &&
            typeof (value as Readable).pipe === 'function',
        );
    }

    #isWebReadableStream(value: unknown): value is ReadableStream {
        return Boolean(
            value &&
            typeof value === 'object' &&
            typeof (value as ReadableStream).getReader === 'function',
        );
    }

    /**
     * With a `budget`, a body that outgrows it fails with `budget.overflow()`,
     * which aborts the upload. The latest chunk is held back until the next one
     * arrives or the body ends, so the store never receives a body of the
     * expected length that then turns out to be longer.
     */
    #createCountingStream(
        source: Readable,
        uploadTracker?: UploadProgressTrackerLike,
        budget?: UploadByteBudget,
    ): {
        stream: Readable;
        uploadedSize: () => number;
        contentHashSha256: () => string;
        overflowError: () => Error | null;
        releaseSource: () => void;
    } {
        let uploadedBytes = 0;
        let overflowError: Error | null = null;
        let held: Buffer | Uint8Array | string | null = null;
        const hash = createHash('sha256');
        const countingStream = new Transform({
            transform(
                chunk: unknown,
                _encoding: string,
                callback: TransformCallback,
            ) {
                let chunkLength = 0;
                if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
                    chunkLength = chunk.byteLength;
                    hash.update(chunk);
                } else if (typeof chunk === 'string') {
                    chunkLength = Buffer.byteLength(chunk);
                    hash.update(chunk);
                }
                uploadedBytes += chunkLength;
                if (budget) {
                    budget.remaining -= chunkLength;
                    if (budget.remaining < 0) {
                        overflowError = budget.overflow();
                        callback(overflowError);
                        return;
                    }
                }
                if (chunkLength > 0 && uploadTracker) {
                    uploadTracker.add(chunkLength);
                }
                if (!budget) {
                    callback(null, chunk as Buffer | Uint8Array | string);
                    return;
                }
                if (held !== null) this.push(held);
                held = chunk as Buffer | Uint8Array | string;
                callback();
            },
            flush(callback: TransformCallback) {
                if (held !== null) this.push(held);
                held = null;
                callback();
            },
        });

        // `finished` keeps an 'error' listener attached to `countingStream` for
        // its whole lifetime: the consumer is an object-store upload that may
        // not have subscribed yet when a client disconnects mid-request, and an
        // unheard 'error' ends the process. Any other failure tears down the
        // source too. An overflow leaves it running and drains it instead, so a
        // request body (or the multipart parser feeding this part) still
        // finishes and the request can be answered.
        const releaseSource = () => {
            source.unpipe(countingStream);
            source.resume();
        };
        source.on('error', (error) => countingStream.destroy(error));
        finished(countingStream, (error) => {
            if (!error) return;
            if (error === overflowError) {
                releaseSource();
                return;
            }
            console.warn('upload stream ended early:', error.message);
            source.destroy(error);
        });
        source.pipe(countingStream);

        return {
            stream: countingStream,
            uploadedSize: () => uploadedBytes,
            contentHashSha256: () => hash.digest('hex'),
            overflowError: () => overflowError,
            releaseSource,
        };
    }

    /**
     * `streamBudget` caps a body of unknown length; one of known length is the
     * caller's to check against storage before it uploads.
     */
    async #toUploadBody(
        content: WriteRequest['fileContent'],
        encoding: WriteRequest['encoding'],
        uploadTracker?: UploadProgressTrackerLike,
        streamBudget?: UploadByteBudget,
    ): Promise<UploadPayload> {
        if (Buffer.isBuffer(content)) {
            const hash = createHash('sha256');
            hash.update(content);
            return {
                body: content,
                contentLength: content.byteLength,
                uploadedSize: () => content.byteLength,
                contentHashSha256: hash.digest('hex'),
            };
        }
        if (this.#isBinaryPayload(content)) {
            const buffer = Buffer.from(content.base64, 'base64');
            const hash = createHash('sha256');
            hash.update(buffer);
            return {
                body: buffer,
                contentLength: buffer.byteLength,
                uploadedSize: () => buffer.byteLength,
                contentHashSha256: hash.digest('hex'),
            };
        }
        if (typeof content === 'string') {
            if (encoding === 'base64') {
                const buffer = Buffer.from(content, 'base64');
                const hash = createHash('sha256');
                hash.update(buffer);
                return {
                    body: buffer,
                    contentLength: buffer.byteLength,
                    uploadedSize: () => buffer.byteLength,
                    contentHashSha256: hash.digest('hex'),
                };
            }
            if (
                typeof encoding === 'string' &&
                encoding &&
                !Buffer.isEncoding(encoding)
            ) {
                throw new HttpError(400, 'Unknown `encoding`', {
                    legacyCode: 'bad_request',
                });
            }
            const buffer = Buffer.from(content, encoding ?? 'utf8');
            const hash = createHash('sha256');
            hash.update(buffer);
            return {
                body: buffer,
                contentLength: buffer.byteLength,
                uploadedSize: () => buffer.byteLength,
                contentHashSha256: hash.digest('hex'),
            };
        }
        if (content instanceof Uint8Array) {
            const hash = createHash('sha256');
            hash.update(content);
            return {
                body: content,
                contentLength: content.byteLength,
                uploadedSize: () => content.byteLength,
                contentHashSha256: hash.digest('hex'),
            };
        }
        if (content instanceof ArrayBuffer) {
            const buffer = Buffer.from(content);
            const hash = createHash('sha256');
            hash.update(buffer);
            return {
                body: buffer,
                contentLength: buffer.byteLength,
                uploadedSize: () => buffer.byteLength,
                contentHashSha256: hash.digest('hex'),
            };
        }
        if (this.#isNodeStream(content)) {
            const streamPayload = this.#createCountingStream(
                content,
                uploadTracker,
                streamBudget,
            );
            return {
                body: streamPayload.stream,
                uploadedSize: streamPayload.uploadedSize,
                contentHashSha256: null,
                finalizeContentHashSha256: () =>
                    streamPayload.contentHashSha256(),
                overflowError: streamPayload.overflowError,
                releaseSource: streamPayload.releaseSource,
            };
        }
        if (this.#isWebReadableStream(content)) {
            const reader = content.getReader();
            const asyncIterable = {
                async *[Symbol.asyncIterator](): AsyncGenerator<
                    Uint8Array,
                    void,
                    void
                > {
                    while (true) {
                        const readResult = await reader.read();
                        if (readResult.done) {
                            return;
                        }
                        if (readResult.value) {
                            yield readResult.value;
                        }
                    }
                },
            };
            const streamPayload = this.#createCountingStream(
                Readable.from(asyncIterable),
                uploadTracker,
                streamBudget,
            );
            return {
                body: streamPayload.stream,
                uploadedSize: streamPayload.uploadedSize,
                contentHashSha256: null,
                finalizeContentHashSha256: () =>
                    streamPayload.contentHashSha256(),
                overflowError: streamPayload.overflowError,
                releaseSource: streamPayload.releaseSource,
            };
        }
        if (content instanceof Blob) {
            const reader = content.stream().getReader();
            const asyncIterable = {
                async *[Symbol.asyncIterator](): AsyncGenerator<
                    Uint8Array,
                    void,
                    void
                > {
                    while (true) {
                        const readResult = await reader.read();
                        if (readResult.done) {
                            return;
                        }
                        if (readResult.value) {
                            yield readResult.value;
                        }
                    }
                },
            };
            const streamPayload = this.#createCountingStream(
                Readable.from(asyncIterable),
                uploadTracker,
            );
            return {
                body: streamPayload.stream,
                contentLength: Number.isFinite(content.size)
                    ? content.size
                    : undefined,
                uploadedSize: streamPayload.uploadedSize,
                contentHashSha256: null,
                finalizeContentHashSha256: () =>
                    streamPayload.contentHashSha256(),
                releaseSource: streamPayload.releaseSource,
            };
        }

        throw new HttpError(400, 'Unsupported file content payload', {
            legacyCode: 'bad_request',
        });
    }

    async #uploadContent(
        input: ServerUploadInput,
        region: string,
        uploadBody: UploadPayload,
    ): Promise<string | undefined> {
        let versionId: string | undefined;
        try {
            versionId = await this.stores.s3Object.uploadFromServer(
                { ...input, streamedSize: uploadBody.uploadedSize },
                region,
            );
        } catch (error) {
            // Nothing reads the body any more, and a source left piped into it
            // would never finish its request.
            uploadBody.releaseSource?.();
            const overflow = uploadBody.overflowError?.();
            if (overflow) throw overflow;
            if (error instanceof UploadBodyStalledError) {
                throw new HttpError(
                    408,
                    'File content stopped arriving before the upload finished',
                    { legacyCode: 'client_upload_stalled', cause: error },
                );
            }
            // A stream is sent with the caller's declared size as its length,
            // so a body that ends short of it is a bad request.
            if (
                uploadBody.contentLength === undefined &&
                isIncompleteBodyError(error)
            ) {
                throw new HttpError(
                    400,
                    'File content is shorter than its declared size',
                    { legacyCode: 'bad_request' },
                );
            }
            throw error;
        }
        const overflow = uploadBody.overflowError?.();
        if (overflow) throw overflow;
        return versionId;
    }

    /**
     * Deletes the batch's uploaded objects, never the file an overwrite
     * replaces. `failedIndexes` are items whose upload failed: the store may
     * hold their object all the same.
     */
    async #cleanupPreparedBatchUploads(
        preparedBatch: PreparedBatchWrite,
        uploadedItems: UploadedBatchWriteItem[],
        rowsMayExist: boolean,
        failedIndexes: Iterable<number> = [],
    ): Promise<void> {
        const stagedByIndex = new Map<
            number,
            { key: string; versionId?: string }
        >();
        for (const index of failedIndexes) {
            const key = preparedBatch.itemsByIndex.get(index)?.objectKey;
            if (key) stagedByIndex.set(index, { key });
        }
        for (const { index, objectKey, versionId } of uploadedItems) {
            stagedByIndex.set(index, { key: objectKey, versionId });
        }
        const uploads = [...stagedByIndex].flatMap(([index, staged]) => {
            const { key, versionId } = staged;
            const preparedItem = preparedBatch.itemsByIndex.get(index);
            if (!preparedItem || key === preparedItem.existingEntry?.uuid) {
                return [];
            }
            return [
                {
                    bucket: preparedItem.normalizedInput.bucket,
                    region: preparedItem.normalizedInput.bucketRegion,
                    key,
                    ...(preparedItem.existingEntry ? { versionId } : {}),
                },
            ];
        });
        try {
            await this.#deleteFailedUploads(uploads, rowsMayExist);
        } finally {
            await this.#settleUploadReservations(
                preparedBatch.reservations ?? [],
            );
        }
    }

    /**
     * Deletes what a failed write uploaded. Once its rows may have been
     * written, a key a row on the primary holds is kept: some rows of a batch
     * can land before another is refused. `versionId` is for an overwrite's
     * upload only: a new file's key could still turn out to have a row.
     */
    async #deleteFailedUploads(
        uploads: Array<{
            bucket: string;
            region: string;
            key: string;
            versionId?: string;
        }>,
        rowsMayExist: boolean,
    ): Promise<void> {
        if (uploads.length === 0) return;
        let held = new Set<string>();
        if (rowsMayExist) {
            try {
                const rows =
                    await this.stores.fsEntry.getEntriesByUuidsFromPrimary(
                        uploads.map(({ key }) => key),
                    );
                held = new Set(rows.map((row) => row.uuid));
            } catch (error) {
                // Unknown which keys rows hold; leaving litter beats a row with
                // no object.
                console.error('[fs] failed write cleanup skipped', error);
                return;
            }
        }
        await Promise.all(
            uploads
                .filter(({ key }) => !held.has(key))
                .map(({ bucket, region, key, versionId }) =>
                    this.#deleteUploadedObject(bucket, key, region, versionId),
                ),
        );
    }

    async #deleteUploadedObject(
        bucket: string,
        objectKey: string,
        region: string,
        stagedVersionId?: string,
    ): Promise<void> {
        try {
            await this.#deleteStagedObject(
                objectKey,
                { bucket, region },
                stagedVersionId,
            );
        } catch (error) {
            console.error(
                "failed to clean up a write's uploaded object",
                error,
            );
        }
    }

    getMaxSingleUploadSize(): number {
        return this.stores.s3Object.getMaxSingleUploadSize();
    }

    async #cleanupSignedMultipartUploads(
        uploads: SignedMultipartCleanupTarget[],
    ): Promise<void> {
        if (uploads.length === 0) {
            return;
        }

        const cleanupResults = await Promise.allSettled(
            uploads.map((upload) => {
                if (
                    upload.signedUploadResult.uploadMode !== 'multipart' ||
                    !upload.signedUploadResult.multipartUploadId
                ) {
                    return Promise.resolve();
                }

                return this.stores.s3Object.abortMutipartUpload(
                    upload.signedUploadResult.multipartUploadId,
                    upload.bucketRegion,
                    upload.bucket,
                    upload.objectKey,
                );
            }),
        );

        const cleanupFailures = cleanupResults.filter(
            (result) => result.status === 'rejected',
        );
        if (cleanupFailures.length > 0) {
            console.error(
                'prodfsv2 failed to abort signed multipart uploads',
                cleanupFailures,
            );
        }
    }

    #toSignedMultipartCleanupTargets(
        items: Array<{
            index: number;
            normalizedInput: NormalizedWriteInput;
        }>,
        objectKeys: string[],
        signedResultsByIndex: Map<number, SignedUploadResult>,
    ): SignedMultipartCleanupTarget[] {
        return items
            .map((item, index) => {
                const signedUploadResult = signedResultsByIndex.get(item.index);
                const objectKey = objectKeys[index];
                if (!signedUploadResult || !objectKey) {
                    return null;
                }

                return {
                    bucket: item.normalizedInput.bucket,
                    bucketRegion: item.normalizedInput.bucketRegion,
                    objectKey,
                    signedUploadResult,
                };
            })
            .filter((upload): upload is SignedMultipartCleanupTarget =>
                Boolean(upload),
            );
    }

    #toSignedWriteResponse(
        sessionId: string,
        normalizedInput: NormalizedWriteInput,
        objectKey: string,
        signedUploadResult: SignedUploadResult,
        entryUid: string = objectKey,
    ): SignedWriteResponse {
        return {
            sessionId,
            uploadMode: signedUploadResult.uploadMode,
            objectKey,
            entryUid,
            bucket: normalizedInput.bucket,
            bucketRegion: normalizedInput.bucketRegion,
            contentType: normalizedInput.contentType,
            expiresAt: signedUploadResult.expiresAt,
            ...(signedUploadResult.url ? { url: signedUploadResult.url } : {}),
            ...(signedUploadResult.multipartUploadId
                ? { multipartUploadId: signedUploadResult.multipartUploadId }
                : {}),
            ...(signedUploadResult.multipartPartSize
                ? { multipartPartSize: signedUploadResult.multipartPartSize }
                : {}),
            ...(signedUploadResult.multipartPartCount
                ? { multipartPartCount: signedUploadResult.multipartPartCount }
                : {}),
            ...(signedUploadResult.multipartPartUrls
                ? { multipartPartUrls: signedUploadResult.multipartPartUrls }
                : {}),
        };
    }

    #toDirectorySignedWriteResponse(
        fsEntry: FSEntry,
        directoryCreated: boolean,
    ): SignedWriteResponse {
        return {
            sessionId: '',
            uploadMode: 'single',
            objectKey: fsEntry.uuid,
            entryUid: fsEntry.uuid,
            bucket: fsEntry.bucket ?? '',
            bucketRegion: fsEntry.bucketRegion ?? '',
            contentType: 'inode/directory',
            expiresAt: Date.now(),
            directoryCreated,
            fsEntry,
        };
    }

    /**
     * For drivers and extensions building an ACL descriptor by hand; services
     * use `ACLService.fsDescriptor`, which reads the store directly.
     */
    async getAncestorChain(path: string): Promise<AncestorChain> {
        return this.stores.fsEntry.getAncestorChain(this.#normalizePath(path));
    }

    async prepareBatchWrites(
        userId: number,
        writeRequests: BatchWritePrepareRequest[],
        storageAllowanceMax?: number,
    ): Promise<PreparedBatchWrite> {
        if (writeRequests.length === 0) {
            return {
                userId,
                items: [],
                itemsByIndex: new Map(),
                ...(storageAllowanceMax !== undefined
                    ? { storageAllowanceMax }
                    : {}),
            };
        }

        const normalizedRequests = writeRequests.map((writeRequest, index) => {
            const normalizedInput = this.#normalizeWriteInput(
                userId,
                writeRequest.fileMetadata,
            );
            assertStorableContentType(normalizedInput.contentType);
            const requestedThumbnail =
                writeRequest.thumbnailData ?? normalizedInput.thumbnail ?? null;
            normalizedInput.thumbnail = null;
            return {
                index,
                normalizedInput,
                requestedThumbnail,
                guiMetadata: writeRequest.guiMetadata,
            };
        });

        const resolvedTargets = await this.#resolveWriteTargets(
            userId,
            normalizedRequests.map((request) => ({
                index: request.index,
                normalizedInput: request.normalizedInput,
            })),
        );
        const resolvedTargetMap = new Map<number, WriteTargetResolutionResult>(
            resolvedTargets.map((resolvedTarget) => [
                resolvedTarget.index,
                resolvedTarget,
            ]),
        );
        const resolvedRequests = normalizedRequests.map((request) => {
            const resolvedTarget = resolvedTargetMap.get(request.index);
            if (!resolvedTarget) {
                throw new Error(
                    `Failed to resolve write target for index ${request.index}`,
                );
            }
            return {
                ...request,
                normalizedInput: resolvedTarget.normalizedInput,
                existingEntry: resolvedTarget.existingEntry,
                wasOverwrite: resolvedTarget.wasOverwrite,
            };
        });

        await this.stores.fsEntry.resolveParentDirectoriesBatch(
            userId,
            resolvedRequests.map((item) => ({
                parentPath: pathPosix.dirname(item.normalizedInput.path),
                createPaths: item.normalizedInput.createMissingParents,
            })),
        );

        const items = resolvedRequests.map((item) => ({
            index: item.index,
            normalizedInput: item.normalizedInput,
            existingEntry: item.existingEntry,
            objectKey: uuidv4(),
            wasOverwrite: item.wasOverwrite,
            requestedThumbnail: item.requestedThumbnail,
            guiMetadata: item.guiMetadata,
        }));
        const itemsByIndex = new Map<number, (typeof items)[number]>();
        for (const item of items) {
            itemsByIndex.set(item.index, item);
        }

        return {
            userId,
            items,
            itemsByIndex,
            ...(storageAllowanceMax !== undefined
                ? { storageAllowanceMax }
                : {}),
        };
    }

    async assertStorageAllowanceForPreparedBatch(
        preparedBatch: PreparedBatchWrite,
        uploadedItems?: UploadedBatchWriteItem[],
        storageAllowanceMaxOverride?: number,
    ): Promise<void> {
        if (preparedBatch.items.length === 0) {
            return;
        }

        const { reservations = [], userId } = preparedBatch;
        const uploadedSizes = new Map(
            uploadedItems?.map((item) => [item.index, item.uploadedSize]),
        );
        const sizeOf = (item: PreparedBatchWriteItem) =>
            uploadedSizes.get(item.index) ?? item.normalizedInput.size;
        // Once reserved, only what came in past its declared size is new.
        const items = preparedBatch.reservations
            ? preparedBatch.items.filter(
                  (item) => sizeOf(item) > item.normalizedInput.size,
              )
            : preparedBatch.items;
        if (items.length === 0) return;

        // One batch can straddle two trees, and each owner pays for its own.
        const [owners, freed] = await Promise.all([
            this.#storageOwnersOf(
                items.map((item) => item.normalizedInput.path),
                userId,
            ),
            this.#freedByOverwrites(items.map((item) => item.existingEntry)),
        ]);
        const ownerOf = (item: PreparedBatchWriteItem) =>
            owners.get(item.normalizedInput.path) ?? userId;
        const { held, headroomByOwner } = await this.#reserveUploadStorage(
            userId,
            items.map((item, i) => ({
                sessionId: uuidv4(),
                path: item.normalizedInput.path,
                ownerId: ownerOf(item),
                incomingSize: sizeOf(item),
                existingSize: preparedBatch.reservations
                    ? Math.max(freed[i]!, item.normalizedInput.size)
                    : freed[i]!,
                expiresInSeconds: STORE_RESERVATION_SECONDS,
            })),
            storageAllowanceMaxOverride ?? preparedBatch.storageAllowanceMax,
        );
        preparedBatch.reservations = [...reservations, ...held];
        // Checked before the uploads: what the owner has left caps them.
        if (!uploadedItems) {
            const budgetByOwner = new Map<number, UploadByteBudget>();
            for (const [owner, remaining] of headroomByOwner) {
                budgetByOwner.set(owner, {
                    remaining,
                    overflow: storageLimitError,
                });
            }
            preparedBatch.storageBudgets = new Map(
                items.map((item) => [
                    item.index,
                    budgetByOwner.get(ownerOf(item))!,
                ]),
            );
        }
    }

    async uploadPreparedBatchItem(
        input: UploadPreparedBatchItemInput,
    ): Promise<UploadedBatchWriteItem> {
        const preparedItem = input.preparedBatch.itemsByIndex.get(
            input.itemIndex,
        );
        if (!preparedItem) {
            throw new HttpError(
                400,
                `Batch metadata was not found for index ${input.itemIndex}`,
                { legacyCode: 'bad_request' },
            );
        }

        const storageBudget = input.preparedBatch.storageBudgets?.get(
            preparedItem.index,
        );
        const declaredSize = preparedItem.normalizedInput.size;
        const uploadBody = await this.#toUploadBody(
            input.fileContent,
            input.encoding,
            input.uploadTracker,
            streamBudgetFor(declaredSize, storageBudget),
        );
        drawKnownLength(uploadBody, declaredSize, storageBudget);

        const versionId = await this.#uploadContent(
            {
                bucket: preparedItem.normalizedInput.bucket,
                objectKey: preparedItem.objectKey,
                contentType: preparedItem.normalizedInput.contentType,
                body: uploadBody.body,
                ...(uploadBody.contentLength !== undefined
                    ? { contentLength: uploadBody.contentLength }
                    : {}),
                ...(Number.isFinite(preparedItem.normalizedInput.size)
                    ? { sizeHint: preparedItem.normalizedInput.size }
                    : {}),
            },
            preparedItem.normalizedInput.bucketRegion,
            uploadBody,
        );

        const uploadedSize = uploadBody.uploadedSize();
        if (input.uploadTracker) {
            const currentTrackedSize = Number(
                input.uploadTracker.progress ?? 0,
            );
            if (uploadedSize > currentTrackedSize) {
                input.uploadTracker.add(uploadedSize - currentTrackedSize);
            }
        }

        return {
            index: preparedItem.index,
            objectKey: preparedItem.objectKey,
            uploadedSize,
            contentHashSha256: uploadBody.finalizeContentHashSha256
                ? uploadBody.finalizeContentHashSha256()
                : uploadBody.contentHashSha256,
            versionId,
        };
    }

    async finalizePreparedBatchWrites(
        preparedBatch: PreparedBatchWrite,
        uploadedItems: UploadedBatchWriteItem[],
    ): Promise<WriteResponse[]> {
        let rowsMayExist = false;
        try {
            if (preparedBatch.items.length !== uploadedItems.length) {
                throw new HttpError(
                    400,
                    'Some batch files were missing upload content',
                    { legacyCode: 'bad_request' },
                );
            }

            await this.assertStorageAllowanceForPreparedBatch(
                preparedBatch,
                uploadedItems,
            );

            const uploadedItemMap = new Map<number, UploadedBatchWriteItem>();
            for (const uploadedItem of uploadedItems) {
                uploadedItemMap.set(uploadedItem.index, uploadedItem);
            }

            const createItems = preparedBatch.items.map((item) => {
                const uploadedItem = uploadedItemMap.get(item.index);
                if (!uploadedItem) {
                    throw new HttpError(
                        400,
                        `Missing uploaded file content for index ${item.index}`,
                        { legacyCode: 'bad_request' },
                    );
                }
                item.normalizedInput.size = uploadedItem.uploadedSize;
                return {
                    input: this.#toCreateInput(
                        item.normalizedInput,
                        uploadedItem.objectKey,
                    ),
                    liveKey: item.existingEntry?.uuid,
                    versionId: uploadedItem.versionId,
                };
            });

            rowsMayExist = true;
            const fsEntries = await this.#createUploadedEntries(createItems);
            await this.#settleUploadReservations(
                preparedBatch.reservations ?? [],
            );
            return preparedBatch.items.map((item, index) => {
                const fsEntry = fsEntries[index];
                if (!fsEntry) {
                    throw new Error(
                        `Failed to resolve batch write result at index ${index}`,
                    );
                }
                const uploadedItem = uploadedItemMap.get(item.index);
                this.#emitFsEvent(
                    item.wasOverwrite ? 'fs.write.file' : 'fs.create.file',
                    fsEntry,
                );
                return {
                    fsEntry,
                    wasOverwrite: item.wasOverwrite,
                    requestedThumbnail: item.requestedThumbnail,
                    contentHashSha256: uploadedItem?.contentHashSha256 ?? null,
                };
            });
        } catch (error) {
            await this.#cleanupPreparedBatchUploads(
                preparedBatch,
                uploadedItems,
                rowsMayExist,
            );
            throw error;
        }
    }

    async startUrlWrite(
        userId: number,
        signedWriteRequest: SignedWriteRequest,
        storageAllowanceMax?: number,
    ): Promise<SignedWriteResponse> {
        const result = await this.startUrlWriteWithCreatedDirectories(
            userId,
            signedWriteRequest,
            storageAllowanceMax,
        );
        return result.response;
    }

    async startUrlWriteWithCreatedDirectories(
        userId: number,
        signedWriteRequest: SignedWriteRequest,
        storageAllowanceMax?: number,
    ): Promise<StartSignedWriteResult> {
        let normalizedInput = this.#normalizeWriteInput(
            userId,
            signedWriteRequest.fileMetadata,
        );
        if (signedWriteRequest.directory) {
            await this.#assertCreatesNoForeignAppData(normalizedInput.path);
            const { entries, createdDirectoryEntries } =
                await this.stores.fsEntry.ensureDirectoriesForUserWithCreated(
                    userId,
                    [
                        {
                            path: normalizedInput.path,
                            createPaths: normalizedInput.createMissingParents,
                        },
                    ],
                );
            const [directoryEntry] = entries;
            if (!directoryEntry) {
                throw new Error(
                    'Failed to resolve directory entry after start write',
                );
            }
            return {
                response: this.#toDirectorySignedWriteResponse(
                    directoryEntry,
                    createdDirectoryEntries.some(
                        (entry) => entry.uuid === directoryEntry.uuid,
                    ),
                ),
                createdDirectoryEntries,
            };
        }

        const [resolvedTarget] = await this.#resolveWriteTargets(userId, [
            {
                index: 0,
                normalizedInput,
            },
        ]);
        if (!resolvedTarget) {
            throw new Error('Failed to resolve write target');
        }
        normalizedInput = resolvedTarget.normalizedInput;
        const existingEntry = resolvedTarget.existingEntry;

        const [existingSize] = await this.#freedByOverwrites([existingEntry]);
        const parentPath = pathPosix.dirname(normalizedInput.path);
        const sessionId = uuidv4();
        const expiresInSeconds =
            signedWriteRequest.expiresInSeconds ??
            DEFAULT_SIGNED_UPLOAD_EXPIRY_SECONDS;

        // Reserve before creating any parent, so an over-quota start writes
        // nothing.
        const { held: reservedLeases } = await this.#reserveUploadStorage(
            userId,
            [
                {
                    sessionId,
                    path: normalizedInput.path,
                    incomingSize: normalizedInput.size,
                    existingSize: existingSize!,
                    expiresInSeconds,
                },
            ],
            storageAllowanceMax,
        );

        try {
            const { parentEntries, createdDirectoryEntries } =
                await this.stores.fsEntry.resolveParentDirectoriesBatchWithCreated(
                    userId,
                    [
                        {
                            parentPath,
                            createPaths: normalizedInput.createMissingParents,
                        },
                    ],
                );
            const [parentEntry] = parentEntries;
            if (!parentEntry) {
                throw new Error(
                    'Failed to resolve parent directory for signed write',
                );
            }

            // Staged: only the authorized completion puts it on the live key.
            const objectKey = uuidv4();
            const uploadMode = this.#determineUploadMode(
                signedWriteRequest.uploadMode,
                normalizedInput.size,
            );
            // On a single upload the client sends its own type.
            if (uploadMode === 'multipart') {
                assertStorableContentType(normalizedInput.contentType);
            }
            const createInput = this.#toCreateInput(normalizedInput, objectKey);

            const signedUploadResult =
                await this.stores.s3Object.createSignedUploadUrl(
                    {
                        bucket: normalizedInput.bucket,
                        objectKey,
                        size: normalizedInput.size,
                        contentType: normalizedInput.contentType,
                        uploadMode,
                        expiresInSeconds,
                        multipartPartSize: normalizedInput.multipartPartSize,
                    },
                    normalizedInput.bucketRegion,
                );

            const reservation = reservedLeases.find(
                (lease) => lease.sessionId === sessionId,
            );
            const pendingUploadInput: PendingUploadCreateInput = {
                sessionId,
                userId,
                appId: normalizedInput.associatedAppId ?? null,
                parentUid: parentEntry.uuid,
                parentPath: parentEntry.path,
                targetName: pathPosix.basename(normalizedInput.path),
                targetPath: normalizedInput.path,
                overwriteTargetUid: existingEntry?.uuid ?? null,
                contentType: normalizedInput.contentType,
                size: normalizedInput.size,
                checksumSha256: normalizedInput.checksumSha256 ?? null,
                uploadMode,
                multipartUploadId: signedUploadResult.multipartUploadId ?? null,
                multipartPartSize: signedUploadResult.multipartPartSize ?? null,
                multipartPartCount:
                    signedUploadResult.multipartPartCount ?? null,
                storageProvider: 's3',
                bucket: normalizedInput.bucket,
                bucketRegion: normalizedInput.bucketRegion,
                objectKey,
                metadataJson: JSON.stringify(createInput),
                expiresAt: signedUploadResult.expiresAt,
                reservationOwnerId: reservation?.ownerId ?? null,
                reservedBytes: reservation?.bytes ?? null,
            };

            try {
                await this.stores.fsEntry.createPendingEntry(
                    pendingUploadInput,
                );
            } catch (error) {
                await this.#cleanupSignedMultipartUploads([
                    {
                        bucket: normalizedInput.bucket,
                        bucketRegion: normalizedInput.bucketRegion,
                        objectKey,
                        signedUploadResult,
                    },
                ]);
                throw error;
            }

            return {
                response: this.#toSignedWriteResponse(
                    sessionId,
                    normalizedInput,
                    objectKey,
                    signedUploadResult,
                    existingEntry?.uuid ?? objectKey,
                ),
                createdDirectoryEntries,
            };
        } catch (error) {
            await this.#releaseUploadReservations(reservedLeases);
            throw error;
        }
    }

    async batchStartUrlWrites(
        userId: number,
        signedWriteRequests: SignedWriteRequest[],
        storageAllowanceMax?: number,
    ): Promise<SignedWriteResponse[]> {
        const result = await this.batchStartUrlWritesWithCreatedDirectories(
            userId,
            signedWriteRequests,
            storageAllowanceMax,
        );
        return result.responses;
    }

    async batchStartUrlWritesWithCreatedDirectories(
        userId: number,
        signedWriteRequests: SignedWriteRequest[],
        storageAllowanceMax?: number,
    ): Promise<BatchStartSignedWriteResult> {
        if (signedWriteRequests.length === 0) {
            return {
                responses: [],
                createdDirectoryEntries: [],
            };
        }

        const normalizedRequests = signedWriteRequests.map(
            (signedWriteRequest, index) => ({
                index,
                request: signedWriteRequest,
                isDirectory: Boolean(signedWriteRequest.directory),
                normalizedInput: this.#normalizeWriteInput(
                    userId,
                    signedWriteRequest.fileMetadata,
                ),
            }),
        );
        const responsesByIndex = new Map<number, SignedWriteResponse>();
        const createdDirectoryEntriesByPath = new Map<string, FSEntry>();

        const directoryItems = normalizedRequests.filter(
            (item) => item.isDirectory,
        );
        const directoryPathSet = new Set<string>();
        for (const directoryItem of directoryItems) {
            const targetPath = directoryItem.normalizedInput.path;
            if (directoryPathSet.has(targetPath)) {
                throw new HttpError(
                    409,
                    `Batch contains duplicate target path: ${pathPosix.basename(targetPath)}`,
                    { legacyCode: 'conflict' },
                );
            }
            directoryPathSet.add(targetPath);
        }
        await this.#assertCreatesNoForeignAppData(...directoryPathSet);
        // Directories this batch will create, which file targets are resolved
        // against before they exist.
        const pendingDirectoryPaths = new Set<string>();
        for (const directoryItem of directoryItems) {
            if (!directoryItem.normalizedInput.createMissingParents) {
                continue;
            }
            for (
                let path = directoryItem.normalizedInput.path;
                path !== '/';
                path = pathPosix.dirname(path)
            ) {
                pendingDirectoryPaths.add(path);
            }
        }

        const fileItems = normalizedRequests.filter(
            (item) => !item.isDirectory,
        );
        const resolvedTargets =
            fileItems.length > 0
                ? await this.#resolveWriteTargets(
                      userId,
                      fileItems.map((item) => ({
                          index: item.index,
                          normalizedInput: item.normalizedInput,
                      })),
                      pendingDirectoryPaths,
                  )
                : [];
        const resolvedTargetMap = new Map<number, WriteTargetResolutionResult>(
            resolvedTargets.map((resolvedTarget) => [
                resolvedTarget.index,
                resolvedTarget,
            ]),
        );
        const resolvedFileItems = fileItems.map((item) => {
            const resolvedTarget = resolvedTargetMap.get(item.index);
            if (!resolvedTarget) {
                throw new Error(
                    `Failed to resolve write target for batch index ${item.index}`,
                );
            }

            return {
                ...item,
                normalizedInput: resolvedTarget.normalizedInput,
                existingEntry: resolvedTarget.existingEntry,
            };
        });

        const sessionIds = resolvedFileItems.map(() => uuidv4());
        const freed = await this.#freedByOverwrites(
            resolvedFileItems.map((item) => item.existingEntry),
        );
        const claims: UploadReservationClaim[] = resolvedFileItems.map(
            (item, index) => ({
                sessionId: sessionIds[index] as string,
                path: item.normalizedInput.path,
                incomingSize: item.normalizedInput.size,
                existingSize: freed[index]!,
                expiresInSeconds:
                    item.request.expiresInSeconds ??
                    DEFAULT_SIGNED_UPLOAD_EXPIRY_SECONDS,
            }),
        );

        // Reserve before creating any directory, so an over-quota batch writes
        // nothing. A directory-only batch has no claims and reserves nothing.
        const { held: reservedLeases } = await this.#reserveUploadStorage(
            userId,
            claims,
            storageAllowanceMax,
        );
        try {
            if (directoryItems.length > 0) {
                const {
                    entries: ensuredDirectoryEntries,
                    createdDirectoryEntries,
                } =
                    await this.stores.fsEntry.ensureDirectoriesForUserWithCreated(
                        userId,
                        directoryItems.map((item) => ({
                            path: item.normalizedInput.path,
                            createPaths:
                                item.normalizedInput.createMissingParents,
                        })),
                    );
                for (const createdDirectoryEntry of createdDirectoryEntries) {
                    createdDirectoryEntriesByPath.set(
                        createdDirectoryEntry.path,
                        createdDirectoryEntry,
                    );
                }

                for (let index = 0; index < directoryItems.length; index++) {
                    const item = directoryItems[index];
                    const directoryEntry = ensuredDirectoryEntries[index];
                    if (!item || !directoryEntry) {
                        throw new Error(
                            'Failed to build directory response from batch start data',
                        );
                    }
                    responsesByIndex.set(
                        item.index,
                        this.#toDirectorySignedWriteResponse(
                            directoryEntry,
                            createdDirectoryEntriesByPath.get(
                                directoryEntry.path,
                            )?.uuid === directoryEntry.uuid,
                        ),
                    );
                }
            }

            if (resolvedFileItems.length > 0) {
                const reservationBySessionId = new Map(
                    reservedLeases.map((lease) => [lease.sessionId, lease]),
                );
                const {
                    parentEntries,
                    createdDirectoryEntries: createdParentDirectoryEntries,
                } =
                    await this.stores.fsEntry.resolveParentDirectoriesBatchWithCreated(
                        userId,
                        resolvedFileItems.map((item) => ({
                            parentPath: pathPosix.dirname(
                                item.normalizedInput.path,
                            ),
                            createPaths:
                                item.normalizedInput.createMissingParents,
                        })),
                    );
                for (const createdParentDirectoryEntry of createdParentDirectoryEntries) {
                    createdDirectoryEntriesByPath.set(
                        createdParentDirectoryEntry.path,
                        createdParentDirectoryEntry,
                    );
                }

                // Staged, as the single path.
                const objectKeys = resolvedFileItems.map(() => uuidv4());
                const uploadModes = resolvedFileItems.map((item) => {
                    const uploadMode = this.#determineUploadMode(
                        item.request.uploadMode,
                        item.normalizedInput.size,
                    );
                    if (uploadMode === 'multipart') {
                        assertStorableContentType(
                            item.normalizedInput.contentType,
                        );
                    }
                    return uploadMode;
                });

                const signedResultsByIndex = new Map<
                    number,
                    SignedUploadResult
                >();
                const writesByRegion = new Map<
                    string,
                    Array<{
                        requestIndex: number;
                        input: {
                            bucket: string;
                            objectKey: string;
                            size: number;
                            contentType: string;
                            uploadMode: UploadMode;
                            expiresInSeconds: number;
                            multipartPartSize?: number;
                        };
                    }>
                >();
                for (let index = 0; index < resolvedFileItems.length; index++) {
                    const item = resolvedFileItems[index];
                    const objectKey = objectKeys[index];
                    const uploadMode = uploadModes[index];
                    if (!item || !objectKey || !uploadMode) {
                        throw new Error(
                            'Failed to build batch signed upload request',
                        );
                    }
                    const regionEntries =
                        writesByRegion.get(item.normalizedInput.bucketRegion) ??
                        [];
                    regionEntries.push({
                        requestIndex: item.index,
                        input: {
                            bucket: item.normalizedInput.bucket,
                            objectKey,
                            size: item.normalizedInput.size,
                            contentType: item.normalizedInput.contentType,
                            uploadMode,
                            expiresInSeconds:
                                item.request.expiresInSeconds ??
                                DEFAULT_SIGNED_UPLOAD_EXPIRY_SECONDS,
                            multipartPartSize:
                                item.normalizedInput.multipartPartSize,
                        },
                    });
                    writesByRegion.set(
                        item.normalizedInput.bucketRegion,
                        regionEntries,
                    );
                }

                const regionResults = await Promise.allSettled(
                    Array.from(writesByRegion.entries()).map(
                        async ([region, regionWrites]) => {
                            const signedResults =
                                await this.stores.s3Object.batchCreateSignedUploadUrls(
                                    regionWrites.map((item) => item.input),
                                    region,
                                );
                            for (
                                let index = 0;
                                index < regionWrites.length;
                                index++
                            ) {
                                const regionWrite = regionWrites[index];
                                const signedResult = signedResults[index];
                                if (!regionWrite || !signedResult) {
                                    throw new Error(
                                        'Failed to map signed upload result to request',
                                    );
                                }
                                signedResultsByIndex.set(
                                    regionWrite.requestIndex,
                                    signedResult,
                                );
                            }
                        },
                    ),
                );
                const signedMultipartCleanupTargets =
                    this.#toSignedMultipartCleanupTargets(
                        resolvedFileItems,
                        objectKeys,
                        signedResultsByIndex,
                    );

                const failedRegionResult = regionResults.find(
                    (result) => result.status === 'rejected',
                );
                if (failedRegionResult?.status === 'rejected') {
                    await this.#cleanupSignedMultipartUploads(
                        signedMultipartCleanupTargets,
                    );

                    throw this.#toError(
                        failedRegionResult.reason,
                        'Failed to create batch signed upload urls',
                    );
                }

                try {
                    const pendingInputs: PendingUploadCreateInput[] = [];
                    for (
                        let index = 0;
                        index < resolvedFileItems.length;
                        index++
                    ) {
                        const item = resolvedFileItems[index];
                        const parentEntry = parentEntries[index];
                        const objectKey = objectKeys[index];
                        const sessionId = sessionIds[index];
                        const uploadMode = uploadModes[index];
                        const existingEntry = item?.existingEntry;
                        if (
                            !item ||
                            !parentEntry ||
                            !objectKey ||
                            !sessionId ||
                            !uploadMode
                        ) {
                            throw new Error(
                                'Failed to build pending upload input from batch start data',
                            );
                        }
                        const signedUploadResult = signedResultsByIndex.get(
                            item.index,
                        );
                        if (!signedUploadResult) {
                            throw new Error(
                                'Failed to resolve signed upload result for batch start data',
                            );
                        }

                        const createInput = this.#toCreateInput(
                            item.normalizedInput,
                            objectKey,
                        );
                        const reservation =
                            reservationBySessionId.get(sessionId);
                        pendingInputs.push({
                            sessionId,
                            userId,
                            appId: item.normalizedInput.associatedAppId ?? null,
                            parentUid: parentEntry.uuid,
                            parentPath: parentEntry.path,
                            targetName: pathPosix.basename(
                                item.normalizedInput.path,
                            ),
                            targetPath: item.normalizedInput.path,
                            overwriteTargetUid: existingEntry?.uuid ?? null,
                            contentType: item.normalizedInput.contentType,
                            size: item.normalizedInput.size,
                            checksumSha256:
                                item.normalizedInput.checksumSha256 ?? null,
                            uploadMode,
                            multipartUploadId:
                                signedUploadResult.multipartUploadId ?? null,
                            multipartPartSize:
                                signedUploadResult.multipartPartSize ?? null,
                            multipartPartCount:
                                signedUploadResult.multipartPartCount ?? null,
                            storageProvider: 's3',
                            bucket: item.normalizedInput.bucket,
                            bucketRegion: item.normalizedInput.bucketRegion,
                            objectKey,
                            metadataJson: JSON.stringify(createInput),
                            expiresAt: signedUploadResult.expiresAt,
                            reservationOwnerId: reservation?.ownerId ?? null,
                            reservedBytes: reservation?.bytes ?? null,
                        });
                    }

                    await this.stores.fsEntry.batchCreatePendingEntries(
                        pendingInputs,
                    );

                    for (
                        let index = 0;
                        index < resolvedFileItems.length;
                        index++
                    ) {
                        const item = resolvedFileItems[index];
                        const sessionId = sessionIds[index];
                        const objectKey = objectKeys[index];
                        if (!item || !sessionId || !objectKey) {
                            throw new Error(
                                'Failed to build signed write response from batch start data',
                            );
                        }
                        const signedUploadResult = signedResultsByIndex.get(
                            item.index,
                        );
                        if (!signedUploadResult) {
                            throw new Error(
                                'Failed to resolve signed upload result for batch response data',
                            );
                        }
                        responsesByIndex.set(
                            item.index,
                            this.#toSignedWriteResponse(
                                sessionId,
                                item.normalizedInput,
                                objectKey,
                                signedUploadResult,
                                item.existingEntry?.uuid ?? objectKey,
                            ),
                        );
                    }
                } catch (error) {
                    await this.#cleanupSignedMultipartUploads(
                        signedMultipartCleanupTargets,
                    );
                    throw error;
                }
            }
        } catch (error) {
            await this.#releaseUploadReservations(reservedLeases);
            throw error;
        }

        const responses = normalizedRequests.map((request) => {
            const response = responsesByIndex.get(request.index);
            if (!response) {
                throw new Error(
                    `Failed to resolve signed batch response for index ${request.index}`,
                );
            }
            return response;
        });
        return {
            responses,
            createdDirectoryEntries: Array.from(
                createdDirectoryEntriesByPath.values(),
            ),
        };
    }

    /**
     * Read-only lookup of pending upload sessions, one per id in request order.
     * Callers use it to re-authorize a session's target path before resuming or
     * completing an upload, since the session outlives the access check
     * `startWrite` made.
     */
    async getUploadSessions(
        userId: number,
        uploadIds: string[],
    ): Promise<PendingUploadSession[]> {
        if (uploadIds.length === 0) {
            return [];
        }
        for (const uploadId of uploadIds) assertUploadId(uploadId);
        const sessions =
            await this.stores.fsEntry.getPendingEntriesBySessionIds(uploadIds);
        return sessions.map((session) => {
            if (!session) {
                throw new HttpError(404, 'Upload session was not found', {
                    legacyCode: 'not_found',
                });
            }
            if (session.userId !== userId) {
                throw new HttpError(403, 'Upload session access denied', {
                    legacyCode: 'forbidden',
                });
            }
            return session;
        });
    }

    /** `preloadedSession`: the caller's read of `request.uploadId`, reused. */
    async signMultipartParts(
        userId: number,
        request: SignMultipartPartsRequest,
        preloadedSession?: PendingUploadSession,
    ): Promise<SignMultipartPartsResponse> {
        assertUploadId(request?.uploadId);
        if (
            !Array.isArray(request.partNumbers) ||
            request.partNumbers.length === 0
        ) {
            throw new HttpError(400, 'Missing partNumbers', {
                legacyCode: 'bad_request',
            });
        }

        const uniquePartNumbers = Array.from(
            new Set(request.partNumbers.map((value) => asNumber(value))),
        );
        if (
            uniquePartNumbers.some(
                (partNumber) =>
                    !Number.isInteger(partNumber) || partNumber <= 0,
            )
        ) {
            throw new HttpError(400, 'Invalid partNumbers', {
                legacyCode: 'bad_request',
            });
        }

        const session =
            preloadedSession ??
            (await this.stores.fsEntry.getPendingEntryBySessionId(
                request.uploadId,
            ));
        if (!session) {
            throw new HttpError(404, 'Upload session was not found', {
                legacyCode: 'not_found',
            });
        }
        if (session.userId !== userId) {
            throw new HttpError(403, 'Upload session access denied', {
                legacyCode: 'forbidden',
            });
        }
        if (session.status !== 'pending') {
            throw new HttpError(
                409,
                `Upload session is not pending (status=${session.status})`,
                { legacyCode: 'conflict' },
            );
        }
        if (session.expiresAt < Date.now()) {
            await this.#refuseExpiredSessions([session]);
        }
        if (session.uploadMode !== 'multipart') {
            throw new HttpError(400, 'Upload session is not multipart', {
                legacyCode: 'bad_request',
            });
        }
        if (!session.multipartUploadId) {
            throw new HttpError(
                400,
                'Multipart upload id missing from session',
                { legacyCode: 'bad_request' },
            );
        }
        const multipartPartCount = session.multipartPartCount;
        if (
            multipartPartCount !== null &&
            uniquePartNumbers.some(
                (partNumber) => partNumber > multipartPartCount,
            )
        ) {
            throw new HttpError(
                400,
                'Part number exceeds multipart part count',
                { legacyCode: 'bad_request' },
            );
        }
        if (!session.bucket || !session.bucketRegion) {
            throw new HttpError(
                500,
                'Upload session storage metadata is missing',
                { legacyCode: 'internal_error' },
            );
        }

        const expiresInSeconds =
            request.expiresInSeconds ?? DEFAULT_SIGNED_UPLOAD_EXPIRY_SECONDS;
        const multipartPartUrls =
            await this.stores.s3Object.createSignedMultipartPartUrls(
                {
                    bucket: session.bucket,
                    objectKey: session.objectKey,
                    multipartUploadId: session.multipartUploadId,
                    partNumbers: uniquePartNumbers,
                    expiresInSeconds,
                    // Re-signed parts need the same size binding the
                    // originals got, or this route hands out unbounded URLs
                    // for a session that was already quota-checked.
                    declaredTotalSize: session.size,
                    ...(session.multipartPartSize !== null
                        ? { multipartPartSize: session.multipartPartSize }
                        : {}),
                },
                session.bucketRegion,
            );

        const expiresAt =
            Date.now() +
            clampSignedUploadExpirySeconds(expiresInSeconds) * 1000;

        return {
            uploadId: session.sessionId,
            multipartUploadId: session.multipartUploadId,
            objectKey: session.objectKey,
            bucket: session.bucket,
            bucketRegion: session.bucketRegion,
            expiresAt,
            multipartPartUrls,
        };
    }

    // 'missing' when the store says the object isn't there.
    async #probeObject(
        bucket: string,
        objectKey: string,
        region: string,
    ): Promise<LandedObject | 'missing'> {
        try {
            return await this.stores.s3Object.headObject(
                bucket,
                objectKey,
                region,
            );
        } catch (error) {
            if (isMissingObjectError(error)) return 'missing';
            console.warn(
                `[fs] object size check failed for ${objectKey}: ${this.#toErrorMessage(error)}`,
            );
            return { size: null };
        }
    }

    #logUnreceivedUploads(sessions: PendingUploadSession[]): void {
        for (const session of sessions) {
            console.warn('[fs] signed upload refused: object not received', {
                sessionId: session.sessionId,
                userId: session.userId,
                appId: session.appId,
                uploadMode: session.uploadMode,
                overwrite: Boolean(session.overwriteTargetUid),
            });
        }
    }

    // Marks the sessions failed, releases their leases, and refuses the batch.
    async #refuseUnreceivedUploads(
        sessions: PendingUploadSession[],
    ): Promise<never> {
        this.#logUnreceivedUploads(sessions);
        try {
            await this.#failSessions(sessions, UPLOAD_NOT_RECEIVED);
        } finally {
            await this.#releaseSessionUploadReservations(sessions);
        }
        throw uploadNotReceivedError();
    }

    // Probes each item into `landed`; refuses the batch if any object never arrived.
    async #probeBatchUploads(
        items: BatchCompletionProbeItem[],
        landed: Map<string, LandedObject>,
    ): Promise<void> {
        if (items.length === 0) return;
        const missing: PendingUploadSession[] = [];
        await runWithConcurrencyLimit(
            items,
            BATCH_OBJECT_REQUEST_CONCURRENCY,
            async (item) => {
                const bucket =
                    item.session.bucket ??
                    item.finalData.bucket ??
                    this.#resolveBucket();
                const region =
                    item.session.bucketRegion ??
                    item.finalData.bucketRegion ??
                    this.#resolveBucketRegion();
                const uploaded = await this.#probeObject(
                    bucket,
                    item.session.objectKey,
                    region,
                );
                if (uploaded === 'missing') {
                    missing.push(item.session);
                    return;
                }
                landed.set(item.session.sessionId, uploaded);
            },
        );
        if (missing.length > 0) {
            await this.#refuseUnreceivedUploads(missing);
        }
    }

    /**
     * Puts a staged overwrite in place, the completion having been allowed.
     * Returns the version the entry's key holds then: `uploadedVersion`, unless
     * the bytes had to move.
     */
    async #promoteStagedOverwrite(
        session: PendingUploadSession,
        size: number,
        bucket: string,
        region: string,
        uploadedVersion: string | undefined,
        input: Pick<FSEntryCreateInput, 'expectedUid'>,
    ): Promise<string | undefined> {
        const liveKey = session.overwriteTargetUid;
        if (!liveKey || liveKey === session.objectKey) return uploadedVersion;
        const at = { bucket, region, size };
        // The completion was allowed against a path, so that is where the
        // entry has to still be; a move since would put the bytes elsewhere.
        // The upload may spell the entry's name in another case or form.
        const target =
            await this.stores.fsEntry.getEntryByUuidFromPrimary(liveKey);
        const refusal =
            !target || !entryNamesMatch(target.path, session.targetPath)
                ? uploadTargetMoved(input)
                : unkeptOverwrite(input, uploadedVersion);
        if (refusal) {
            if (input.expectedUid !== undefined) {
                await this.#deleteVersion(
                    session.objectKey,
                    uploadedVersion,
                    at,
                );
            }
            throw refusal;
        }
        const versionId = await this.#copyObjectOntoKey(
            session.objectKey,
            liveKey,
            at,
            session.contentType,
        );
        await this.#deleteMovedSource(session.objectKey, at, uploadedVersion);
        return versionId;
    }

    /** The staged overwrites among `items`, by the live key each moved onto. */
    #promotedOverwrites(
        items: Array<{
            session: PendingUploadSession;
            size: number;
            bucket: string;
            region: string;
            versionId?: string;
        }>,
    ): Array<{
        liveKey: string;
        bucket: string;
        region: string;
        size: number;
        versionId?: string;
    }> {
        return items.flatMap(({ session, ...location }) => {
            const liveKey = session.overwriteTargetUid;
            return liveKey && liveKey !== session.objectKey
                ? [{ liveKey, ...location }]
                : [];
        });
    }

    async #copyObjectOntoKey(
        fromKey: string,
        toKey: string,
        at: { bucket: string; region: string; size: number },
        contentType?: string | null,
        {
            metadata,
            partsAtOnce,
        }: { metadata?: Record<string, string>; partsAtOnce?: number } = {},
    ): Promise<string | undefined> {
        if (contentType) assertStorableContentType(contentType);
        const versionId = await this.stores.s3Object.copyObjectOfAnySize(
            {
                sourceBucket: at.bucket,
                sourceKey: fromKey,
                destinationBucket: at.bucket,
                destinationKey: toKey,
                ...(contentType ? { contentType } : {}),
                ...(metadata ? { metadata } : {}),
                metadataDirective: 'REPLACE',
            },
            at.region,
            at.size,
            { partsAtOnce },
        );
        setTimeout(
            () => this.#checkSize(toKey, at),
            SIZE_CHECK_DELAY_MS,
        ).unref();
        return versionId;
    }

    /**
     * Two writes to one file can copy in one order and write its row in the
     * other. Each checks once they have settled, so the row ends up with the
     * size of the bytes it serves.
     */
    async #checkSize(
        key: string,
        at: { bucket: string; region: string },
    ): Promise<void> {
        try {
            const [row, stored] = await Promise.all([
                this.stores.fsEntry.getEntryByUuidFromPrimary(key),
                this.#probeObject(at.bucket, key, at.region),
            ]);
            const s3 = this.stores.s3Object;
            if (
                !row ||
                stored === 'missing' ||
                stored.size === null ||
                row.size === stored.size ||
                s3.resolveBucket(row.bucket) !== at.bucket ||
                s3.resolveRegion(row.bucketRegion) !== at.region
            ) {
                return;
            }
            await this.stores.fsEntry.setSizeIfUnchanged(
                key,
                row.size,
                stored.size,
            );
        } catch (error) {
            console.warn('[fs] size check failed', error);
        }
    }

    /**
     * Deletes a staged object, by version where it has one: a plain delete only
     * hides those bytes, so it is the fallback. Never pass a version of an
     * entry's own key.
     */
    async #deleteStagedObject(
        key: string,
        { bucket, region }: { bucket: string; region: string },
        versionId?: string,
    ): Promise<void> {
        const s3 = this.stores.s3Object;
        if (versionId !== undefined) {
            try {
                await s3.deleteObject(bucket, key, region, versionId);
                return;
            } catch (error) {
                console.warn('[fs] staged version left behind:', error);
            }
        }
        await s3.deleteObject(bucket, key, region);
    }

    /** Never throws: the copy already landed, so the source is only litter. */
    async #deleteMovedSource(
        key: string,
        at: { bucket: string; region: string },
        versionId: string | undefined,
    ): Promise<void> {
        try {
            await this.#deleteStagedObject(key, at, versionId);
        } catch (e) {
            console.warn('[fs] moved object left behind:', e);
        }
    }

    /**
     * Creates the rows for objects uploaded under keys of their own. An
     * overwrite copies its bytes onto the entry's key first, refused if the
     * entry has left the path, and then replaces only that row. A new file
     * whose path another writer took first copies onto that writer's key.
     * `versionId` is what each upload was stored as.
     */
    async #createUploadedEntries(items: UploadedEntry[]): Promise<FSEntry[]> {
        const uploads = items.map((item) => ({ ...item }));
        const entries = await this.#placeUploads(uploads);
        await this.services.fileVersion.noteWritten(
            entries.map((entry, i) => ({
                entry,
                versionId: uploads[i]?.versionId,
                replaces: Boolean(uploads[i]?.liveKey),
            })),
        );
        return entries;
    }

    async #placeUploads(uploads: UploadedEntry[]): Promise<FSEntry[]> {
        const overwrites = uploads.filter((upload): upload is MovingUpload =>
            Boolean(upload.liveKey),
        );
        const entries = await this.#writeAfterCopies(
            overwrites,
            { checkTarget: true },
            () =>
                this.stores.fsEntry.batchCreateEntries(
                    uploads.map(({ input, liveKey }) =>
                        liveKey
                            ? { ...input, uuid: liveKey, replaceOnly: true }
                            : input,
                    ),
                    true,
                ),
        );

        const raced = uploads.flatMap((upload, index) => {
            const winner = entries[index];
            if (
                upload.liveKey ||
                !winner ||
                winner.uuid === upload.input.uuid
            ) {
                return [];
            }
            return [{ upload, index, winner }];
        });
        if (raced.length === 0) return entries;
        const written = uploads.flatMap(({ liveKey, versionId }, i) =>
            liveKey ? [{ entry: entries[i]!, versionId, replaces: true }] : [],
        );
        try {
            await this.#copyOntoWinners(raced, entries);
        } catch (error) {
            // These overwrites are done all the same.
            await this.services.fileVersion.noteWritten(written);
            throw error;
        }
        return entries;
    }

    /** Puts each upload in the place of the entry that took its path first. */
    async #copyOntoWinners(
        lost: { upload: UploadedEntry; index: number; winner: FSEntry }[],
        entries: FSEntry[],
    ): Promise<void> {
        const raced = lost.map(({ upload, index, winner }) => ({
            move: Object.assign(upload, { liveKey: winner.uuid }),
            index,
            winner,
        }));
        // The copy lands in this upload's bucket, and the row follows it there;
        // a winner's bytes in another bucket would be left behind uncounted.
        const s3 = this.stores.s3Object;
        if (
            raced.some(({ move, winner }) => {
                const ours = this.#objectLocationOf(move.input);
                return (
                    ours.bucket !== s3.resolveBucket(winner.bucket) ||
                    ours.region !== s3.resolveRegion(winner.bucketRegion)
                );
            })
        ) {
            throw writeTargetChanged();
        }

        const adopted = await this.#writeAfterCopies(
            raced.map(({ move }) => move),
            { checkTarget: false },
            () =>
                this.stores.fsEntry.batchCreateEntries(
                    raced.map(({ move: { input, liveKey } }) => ({
                        ...input,
                        uuid: liveKey,
                        replaceOnly: true,
                    })),
                    true,
                ),
        );
        for (const [i, { index }] of raced.entries()) {
            entries[index] = adopted[i]!;
        }
    }

    /**
     * Copies each upload onto its `liveKey`, then runs `write` while the
     * uploads' own keys are deleted. With `checkTarget`, the entry holding a
     * key must still be at the upload's path. If a copy or `write` fails, the
     * bytes already on a live key are recorded and the error is thrown. Each
     * move's `versionId` becomes its copy's.
     */
    async #writeAfterCopies<T>(
        moves: MovingUpload[],
        { checkTarget }: { checkTarget: boolean },
        write: () => Promise<T>,
    ): Promise<T> {
        // Taken before the copies: a move then carries its copy's version.
        const staged = moves.map(({ input, versionId }) => ({
            input,
            versionId,
        }));
        const copies = await runWithConcurrencyLimitSettled(
            moves,
            8,
            async (move) => {
                const { input, liveKey } = move;
                if (checkTarget) {
                    try {
                        await this.#assertStillAtPath(liveKey, input);
                        const refusal = unkeptOverwrite(input, move.versionId);
                        if (refusal) throw refusal;
                    } catch (error) {
                        if (input.expectedUid !== undefined) {
                            await this.#deleteVersion(
                                input.uuid,
                                move.versionId,
                                this.#objectLocationOf(input),
                            );
                        }
                        throw error;
                    }
                }
                move.versionId = await this.#copyObjectOntoKey(
                    input.uuid,
                    liveKey,
                    this.#objectLocationOf(input),
                    input.contentType,
                );
            },
        );
        const failed = copies.find((result) => result.status === 'rejected');
        if (failed?.status === 'rejected') {
            await this.#recordMovedBytes(
                moves.filter((_, i) => copies[i]?.status === 'fulfilled'),
            );
            throw failed.reason;
        }
        const dropped = runWithConcurrencyLimitSettled(
            staged,
            8,
            ({ input, versionId }) =>
                this.#deleteMovedSource(
                    input.uuid,
                    this.#objectLocationOf(input),
                    versionId,
                ),
        );
        try {
            return await write();
        } catch (error) {
            await this.#recordMovedBytes(moves);
            throw error;
        } finally {
            await dropped;
        }
    }

    /**
     * A cached row at the path is enough to go on: one that has moved since is
     * refused by the replace itself. Anything else, and any write meant for one
     * file, is confirmed on the primary.
     */
    async #assertStillAtPath(
        uuid: string,
        input: Pick<FSEntryCreateInput, 'path' | 'expectedUid'>,
    ): Promise<void> {
        const atPath = (entry: FSEntry | null) =>
            entry !== null && entryNamesMatch(entry.path, input.path);
        if (
            input.expectedUid === undefined &&
            atPath(await this.stores.fsEntry.getEntryByUuid(uuid))
        ) {
            return;
        }
        if (atPath(await this.stores.fsEntry.getEntryByUuidFromPrimary(uuid)))
            return;
        throw uploadTargetMoved(input);
    }

    #objectLocationOf(input: FSEntryCreateInput): {
        bucket: string;
        region: string;
        size: number;
    } {
        return {
            bucket: this.stores.s3Object.resolveBucket(input.bucket),
            region: this.stores.s3Object.resolveRegion(input.bucketRegion),
            size: input.size,
        };
    }

    /**
     * Bytes already moved onto `liveKey` whose row write didn't land, because
     * the file moved or was deleted meanwhile: the row still holding that key
     * records their size, and with no row left the object is deleted.
     */
    async #recordMovedBytes(
        moved: Array<
            | MovingUpload
            | {
                  liveKey: string;
                  bucket: string;
                  region: string;
                  size: number;
                  versionId?: string;
              }
        >,
    ): Promise<void> {
        const kept: WrittenVersion[] = [];
        await Promise.all(
            moved.map(async (item) => {
                const { liveKey, versionId } = item;
                const { bucket, region, size } =
                    'input' in item ? this.#objectLocationOf(item.input) : item;
                try {
                    const entry = await this.stores.fsEntry.updateEntry(
                        liveKey,
                        { size },
                    );
                    kept.push({ entry, versionId, replaces: true, size });
                } catch (error) {
                    if (
                        !(error instanceof HttpError) ||
                        error.statusCode !== 404
                    ) {
                        console.error(
                            '[fs] moved bytes left unrecorded',
                            error,
                        );
                        return;
                    }
                    await this.#deleteUploadedObject(bucket, liveKey, region);
                }
            }),
        );
        await this.services.fileVersion.noteWritten(kept);
    }

    /**
     * The version a completed session left on its entry's key. None when the
     * path was taken meanwhile and the entry is the other writer's.
     */
    #completedVersion(
        session: PendingUploadSession,
        entry: FSEntry,
        versionId: string | undefined,
    ): WrittenVersion {
        const key = session.overwriteTargetUid ?? session.objectKey;
        return {
            entry,
            versionId: entry.uuid === key ? versionId : undefined,
            replaces: Boolean(session.overwriteTargetUid),
        };
    }

    async completeUrlWrite(
        userId: number,
        completeWriteRequest: CompleteWriteRequest,
    ): Promise<CompleteWriteResponse> {
        assertUploadId(completeWriteRequest.uploadId);
        // Read here, not taken from the caller's access check: an abort or a
        // second completion landing during that check must still get a 409.
        const session = await this.stores.fsEntry.getPendingEntryBySessionId(
            completeWriteRequest.uploadId,
        );
        if (!session) {
            throw new HttpError(404, 'Upload session was not found', {
                legacyCode: 'not_found',
            });
        }
        if (session.userId !== userId) {
            throw new HttpError(403, 'Upload session access denied', {
                legacyCode: 'forbidden',
            });
        }
        assertSessionCompletable(session);
        if (session.expiresAt < Date.now()) {
            await this.#refuseExpiredSessions([session]);
        }

        const createInput = this.#parseSessionMetadata(session);
        const requestedThumbnail =
            completeWriteRequest.thumbnailData ?? createInput.thumbnail ?? null;
        createInput.thumbnail = null;

        try {
            const completedVersion =
                session.uploadMode === 'multipart'
                    ? await this.#completeMultipartObject(
                          session,
                          createInput,
                          completeWriteRequest.parts,
                      )
                    : undefined;

            // The size recorded so far is the client-declared value from the
            // start-write request. The presigned URL binds that size as
            // `Content-Length`, but the stored object is still the authority
            // on what landed, so reconcile before persisting — sessions signed
            // before the binding, and stores that don't enforce it, would
            // otherwise understate SUM(size). Mirrors /write.
            const reconcileBucket =
                session.bucket ?? createInput.bucket ?? this.#resolveBucket();
            const reconcileRegion =
                session.bucketRegion ??
                createInput.bucketRegion ??
                this.#resolveBucketRegion();
            const uploaded = await this.#probeObject(
                reconcileBucket,
                session.objectKey,
                reconcileRegion,
            );
            if (uploaded === 'missing') {
                this.#logUnreceivedUploads([session]);
                throw uploadNotReceivedError();
            }
            const versionId = await this.#promoteStagedOverwrite(
                session,
                uploaded.size ?? session.size,
                reconcileBucket,
                reconcileRegion,
                completedVersion ?? uploaded.versionId,
                createInput,
            );
            if (uploaded.size !== null) {
                // Record the true size only — do not re-assert the quota
                // here. The bytes are already in the object store, so a
                // completion-time reject can't reclaim them; it only
                // false-rejects (the start-check may have used a higher
                // storageAllowanceMax override that isn't persisted in the
                // session) and deletes within-quota uploads. Over-declaration
                // is closed at signing time now, so what's left is the
                // bounded check-then-act window the start-check already has.
                createInput.size = uploaded.size;
            }

            let fsEntry: FSEntry;
            try {
                fsEntry = await this.stores.fsEntry.completePendingEntry(
                    session,
                    createInput,
                );
            } catch (error) {
                await this.#recordMovedBytes(
                    this.#promotedOverwrites([
                        {
                            session,
                            size: createInput.size,
                            bucket: reconcileBucket,
                            region: reconcileRegion,
                            versionId,
                        },
                    ]),
                );
                throw error;
            }
            await Promise.all([
                this.#settleSessionUploadReservations([session]),
                this.services.fileVersion.noteWritten([
                    this.#completedVersion(session, fsEntry, versionId),
                ]),
            ]);
            this.#emitFsEvent(
                session.overwriteTargetUid ? 'fs.write.file' : 'fs.create.file',
                fsEntry,
            );
            return {
                sessionId: session.sessionId,
                fsEntry,
                wasOverwrite: Boolean(session.overwriteTargetUid),
                requestedThumbnail,
                thumbnailSessionKey: session.objectKey,
            };
        } catch (error) {
            try {
                await this.#failSessions(
                    [session],
                    error instanceof Error
                        ? error.message
                        : 'Unknown error while completing upload',
                );
            } finally {
                await this.#releaseSessionUploadReservations([session]);
            }
            throw error;
        }
    }

    async batchCompleteUrlWrite(
        userId: number,
        completeWriteRequests: CompleteWriteRequest[],
    ): Promise<CompleteWriteResponse[]> {
        if (completeWriteRequests.length === 0) {
            return [];
        }

        const uploadIds = completeWriteRequests.map(
            (request) => request.uploadId,
        );
        for (const uploadId of uploadIds) assertUploadId(uploadId);
        const uniqueUploadIds = new Set(uploadIds);
        if (uniqueUploadIds.size !== uploadIds.length) {
            throw new HttpError(
                409,
                'Batch contains duplicate upload session ids',
                { legacyCode: 'conflict' },
            );
        }

        // Read fresh for the same reason as completeUrlWrite.
        const sessions =
            await this.stores.fsEntry.getPendingEntriesBySessionIds(uploadIds);
        const completionItems: Array<{
            index: number;
            request: CompleteWriteRequest;
            session: PendingUploadSession;
            finalData: FSEntryCreateInput;
            requestedThumbnail: string | null | undefined;
        }> = [];
        const expiredSessions: PendingUploadSession[] = [];

        for (let index = 0; index < completeWriteRequests.length; index++) {
            const request = completeWriteRequests[index];
            const session = sessions[index];
            if (!request || !session) {
                throw new HttpError(404, 'Upload session was not found', {
                    legacyCode: 'not_found',
                });
            }
            if (session.userId !== userId) {
                throw new HttpError(403, 'Upload session access denied', {
                    legacyCode: 'forbidden',
                });
            }
            assertSessionCompletable(session);
            if (session.expiresAt < Date.now()) {
                expiredSessions.push(session);
                continue;
            }

            const finalData = this.#parseSessionMetadata(session);
            const requestedThumbnail =
                request.thumbnailData ?? finalData.thumbnail ?? null;
            finalData.thumbnail = null;
            completionItems.push({
                index,
                request,
                session,
                finalData,
                requestedThumbnail,
            });
        }

        if (expiredSessions.length > 0) {
            await this.#refuseExpiredSessions(expiredSessions);
        }

        const landed = new Map<string, LandedObject>();
        const singleItems = completionItems.filter(
            (item) => item.session.uploadMode !== 'multipart',
        );
        // Probe the single-mode items before any multipart completion runs —
        // a multipart completion can't be undone if a sibling is refused.
        await this.#probeBatchUploads(singleItems, landed);

        const multipartItems = completionItems.filter(
            (item) => item.session.uploadMode === 'multipart',
        );
        // Part lists, and the types an overwrite stores, are checked before any
        // completion for the same reason.
        const checks = await Promise.allSettled(
            completionItems.map(
                async ({ session, request }): Promise<undefined> => {
                    if (session.uploadMode === 'multipart') {
                        this.#requireEveryPart(session, request.parts);
                    }
                    if (session.overwriteTargetUid) {
                        assertStorableContentType(session.contentType);
                    }
                },
            ),
        );
        const allValid = checks.every((check) => check.status === 'fulfilled');
        const attempted = allValid ? multipartItems : completionItems;
        const outcomes = allValid
            ? await runWithConcurrencyLimitSettled(
                  multipartItems,
                  BATCH_OBJECT_REQUEST_CONCURRENCY,
                  (item) =>
                      this.#completeMultipartObject(
                          item.session,
                          item.finalData,
                          item.request.parts,
                      ),
              )
            : checks;

        const failedItems = attempted.flatMap(({ session }, index) => {
            const outcome = outcomes[index];
            return outcome?.status === 'rejected'
                ? [{ session, reason: outcome.reason as unknown }]
                : [];
        });

        if (failedItems.length > 0) {
            try {
                await Promise.all(
                    failedItems.map((item) =>
                        this.#failSessions(
                            [item.session],
                            this.#toErrorMessage(item.reason),
                        ),
                    ),
                );
            } finally {
                await this.#releaseSessionUploadReservations(
                    failedItems.map((item) => item.session),
                );
            }

            throw this.#toError(
                failedItems[0]!.reason,
                'Failed to complete multipart upload',
            );
        }

        // Also records the multipart sizes.
        await this.#probeBatchUploads(multipartItems, landed);
        const completedVersions = new Map(
            multipartItems.map((item, index) => {
                const completion = outcomes[index];
                return [
                    item.session.sessionId,
                    completion?.status === 'fulfilled'
                        ? completion.value
                        : undefined,
                ];
            }),
        );

        // Record the true sizes only — do not re-assert the quota here. See
        // completeUrlWrite: the bytes are already in the object store so a
        // completion-time reject can't reclaim them, and per-item deletes
        // would destroy the bytes of correctly-declared, within-quota
        // siblings in the batch. Recording real sizes keeps SUM(size)
        // accurate so the next signed-write start-check blocks an
        // over-quota user.
        for (const item of completionItems) {
            const uploadedSize = landed.get(item.session.sessionId)?.size;
            if (typeof uploadedSize !== 'number') continue;
            item.finalData.size = uploadedSize;
        }

        const promotions = completionItems.map((item) => ({
            session: item.session,
            expectedUid: item.finalData.expectedUid,
            size: item.finalData.size ?? item.session.size,
            bucket:
                item.session.bucket ??
                item.finalData.bucket ??
                this.#resolveBucket(),
            region:
                item.session.bucketRegion ??
                item.finalData.bucketRegion ??
                this.#resolveBucketRegion(),
            versionId:
                completedVersions.get(item.session.sessionId) ??
                landed.get(item.session.sessionId)?.versionId,
        }));
        // Each staged overwrite goes onto its live key before any row moves.
        // A failure here leaves the sessions as any other one does, rather
        // than pending with their leases still held.
        try {
            const promoted = await runWithConcurrencyLimitSettled(
                promotions,
                BATCH_OBJECT_REQUEST_CONCURRENCY,
                async (item) => {
                    item.versionId = await this.#promoteStagedOverwrite(
                        item.session,
                        item.size,
                        item.bucket,
                        item.region,
                        item.versionId,
                        item,
                    );
                },
            );
            const refused = promoted.find(
                (result) => result.status === 'rejected',
            );
            if (refused?.status === 'rejected') {
                await this.#recordMovedBytes(
                    this.#promotedOverwrites(
                        promotions.filter(
                            (_, i) => promoted[i]?.status === 'fulfilled',
                        ),
                    ),
                );
                throw refused.reason;
            }
        } catch (error) {
            try {
                await this.#failSessions(
                    completionItems.map((item) => item.session),
                    this.#toErrorMessage(error),
                );
            } finally {
                await this.#releaseSessionUploadReservations(
                    completionItems.map((item) => item.session),
                );
            }
            throw error;
        }

        let completedEntries: FSEntry[];
        try {
            completedEntries =
                await this.stores.fsEntry.batchCompletePendingEntries(
                    completionItems.map((item) => ({
                        session: item.session,
                        finalData: item.finalData,
                    })),
                );
        } catch (error) {
            await this.#recordMovedBytes(this.#promotedOverwrites(promotions));
            // A promoted session's staged object is gone, so only it is spent;
            // the others stay pending for a retry.
            const spent = completionItems
                .map((item) => item.session)
                .filter(
                    (session) =>
                        session.overwriteTargetUid &&
                        session.overwriteTargetUid !== session.objectKey,
                );
            if (spent.length > 0) {
                try {
                    await this.#failSessions(
                        spent,
                        this.#toErrorMessage(error),
                    );
                } finally {
                    await this.#releaseSessionUploadReservations(spent);
                }
            }
            throw error;
        }
        await Promise.all([
            this.#settleSessionUploadReservations(
                completionItems.map((item) => item.session),
            ),
            this.services.fileVersion.noteWritten(
                promotions.flatMap(({ session, versionId }, index) => {
                    const entry = completedEntries[index];
                    return entry
                        ? [this.#completedVersion(session, entry, versionId)]
                        : [];
                }),
            ),
        ]);

        const responseByIndex = new Map<number, CompleteWriteResponse>();
        for (let index = 0; index < completionItems.length; index++) {
            const completionItem = completionItems[index];
            const completedEntry = completedEntries[index];
            if (!completionItem || !completedEntry) {
                throw new Error(
                    'Failed to build completed batch write response',
                );
            }

            this.#emitFsEvent(
                completionItem.session.overwriteTargetUid
                    ? 'fs.write.file'
                    : 'fs.create.file',
                completedEntry,
            );
            responseByIndex.set(completionItem.index, {
                sessionId: completionItem.session.sessionId,
                fsEntry: completedEntry,
                wasOverwrite: Boolean(
                    completionItem.session.overwriteTargetUid,
                ),
                requestedThumbnail: completionItem.requestedThumbnail,
                thumbnailSessionKey: completionItem.session.objectKey,
            });
        }

        const response: CompleteWriteResponse[] = [];
        for (let index = 0; index < completeWriteRequests.length; index++) {
            const result = responseByIndex.get(index);
            if (!result) {
                throw new Error(
                    `Failed to resolve completed batch response for index ${index}`,
                );
            }
            response.push(result);
        }
        return response;
    }

    /** Drops whatever a session that will never complete has uploaded. */
    async #discardSessionUpload(session: PendingUploadSession): Promise<void> {
        const { bucket, bucketRegion } = session;
        if (!bucket || !bucketRegion) return;
        if (session.uploadMode === 'multipart' && session.multipartUploadId) {
            await this.stores.s3Object.abortMutipartUpload(
                session.multipartUploadId,
                bucketRegion,
                bucket,
                session.objectKey,
            );
        } else if (
            session.objectKey !== session.overwriteTargetUid &&
            !(await this.stores.fsEntry.getEntryByUuidFromPrimary(
                session.objectKey,
            ))
        ) {
            // Never the live key, unless the session predates staging. A new
            // file's key may yet get a row, so only an overwrite goes by
            // version.
            const staged = session.overwriteTargetUid
                ? await this.#probeObject(
                      bucket,
                      session.objectKey,
                      bucketRegion,
                  )
                : null;
            if (staged === 'missing') return;
            await this.#deleteStagedObject(
                session.objectKey,
                { bucket, region: bucketRegion },
                staged?.versionId,
            );
        }
    }

    /**
     * Marks expired sessions failed, drops their uploads and reservations, and
     * refuses the request. A failed cleanup is logged: the answer is the same.
     */
    async #refuseExpiredSessions(
        sessions: PendingUploadSession[],
    ): Promise<never> {
        let refused = sessions;
        try {
            const marked = await this.#failSessions(
                sessions,
                'Upload session expired',
            );
            // One a concurrent completion got to first keeps its object, and
            // that completion settles its reservation.
            refused = sessions.filter(({ sessionId }) => marked.has(sessionId));
            await runWithConcurrencyLimit(
                refused,
                BATCH_OBJECT_REQUEST_CONCURRENCY,
                async (session) => {
                    try {
                        await this.#discardSessionUpload(session);
                    } catch (error) {
                        console.error(
                            '[fs] expired upload left in storage',
                            error,
                        );
                    }
                },
            );
        } finally {
            await this.#releaseSessionUploadReservations(refused);
        }
        throw new HttpError(400, 'Upload session expired', {
            legacyCode: 'session_required',
        });
    }

    async abortUrlWrite(userId: number, uploadId: string): Promise<void> {
        assertUploadId(uploadId);
        const session =
            await this.stores.fsEntry.getPendingEntryBySessionId(uploadId);
        if (!session) {
            return;
        }
        if (session.userId !== userId) {
            throw new HttpError(403, 'Upload session access denied', {
                legacyCode: 'forbidden',
            });
        }
        // A completed session's object now backs a live entry, and its
        // reservation is already settled — nothing left for abort to undo.
        if (session.status === 'completed') return;

        try {
            await this.#discardSessionUpload(session);
        } finally {
            try {
                // A completion landing since the read keeps its thumbnail.
                const aborted = await this.stores.fsEntry.abortPendingEntry(
                    session.sessionId,
                    'Upload aborted by caller',
                );
                if (aborted) this.#discardSessionThumbnails([session]);
            } finally {
                await this.#releaseSessionUploadReservations([session]);
            }
        }
    }

    async write(
        userId: number,
        writeRequest: WriteRequest,
        uploadTracker?: UploadProgressTrackerLike,
        storageAllowanceMax?: number,
        homeRegion?: string,
    ): Promise<WriteResponse> {
        const held: HeldUploadReservation[] = [];
        try {
            return await this.#writeHolding(
                held,
                userId,
                writeRequest,
                uploadTracker,
                storageAllowanceMax,
                homeRegion,
            );
        } finally {
            await this.#settleUploadReservations(held);
        }
    }

    /** {@link write}, adding the storage it reserves to `held`. */
    async #writeHolding(
        held: HeldUploadReservation[],
        userId: number,
        writeRequest: WriteRequest,
        uploadTracker?: UploadProgressTrackerLike,
        storageAllowanceMax?: number,
        homeRegion?: string,
    ): Promise<WriteResponse> {
        // Server-only, and a positional argument for that reason: the
        // controllers build `writeRequest` out of the parsed request body, so a
        // field there would let a caller choose its own bucket.
        let normalizedInput = this.#normalizeWriteInput(
            userId,
            writeRequest.fileMetadata,
            homeRegion,
        );
        assertStorableContentType(normalizedInput.contentType);
        // The owner is read off the home segment, which deduping never changes.
        const [[resolvedTarget], storageOwner] = await Promise.all([
            this.#resolveWriteTargets(userId, [
                {
                    index: 0,
                    normalizedInput,
                },
            ]),
            this.#storageOwnerOf(normalizedInput.path, userId),
        ]);
        if (!resolvedTarget) {
            throw new Error('Failed to resolve write target');
        }
        normalizedInput = resolvedTarget.normalizedInput;
        const existingEntry = resolvedTarget.existingEntry;
        const requestedThumbnail =
            writeRequest.thumbnailData ?? normalizedInput.thumbnail ?? null;
        normalizedInput.thumbnail = null;

        const [existingSize] = await this.#freedByOverwrites([existingEntry]);
        const reserve = async (incomingSize: number, coveredSize: number) => {
            const reserved = await this.#reserveUploadStorage(
                userId,
                [
                    {
                        sessionId: uuidv4(),
                        path: normalizedInput.path,
                        ownerId: storageOwner,
                        incomingSize,
                        existingSize: coveredSize,
                        expiresInSeconds: STORE_RESERVATION_SECONDS,
                    },
                ],
                storageAllowanceMax,
            );
            held.push(...reserved.held);
            return reserved.headroomByOwner.get(storageOwner)!;
        };
        const storageBudget: UploadByteBudget = {
            remaining: await reserve(normalizedInput.size, existingSize!),
            overflow: storageLimitError,
        };

        const uploadBody = await this.#toUploadBody(
            writeRequest.fileContent,
            writeRequest.encoding,
            uploadTracker,
            streamBudgetFor(normalizedInput.size, storageBudget),
        );
        drawKnownLength(uploadBody, normalizedInput.size, storageBudget);
        // An overwrite uploads under its own key too, and moves onto the
        // entry's key only once the write is accepted.
        const objectKey = uuidv4();
        let versionId: string | undefined;
        let contentHashSha256: string | null;
        let fsEntry: FSEntry | undefined;
        let rowsMayExist = false;
        try {
            versionId = await this.#uploadContent(
                {
                    bucket: normalizedInput.bucket,
                    objectKey,
                    contentType: normalizedInput.contentType,
                    body: uploadBody.body,
                    ...(uploadBody.contentLength !== undefined
                        ? { contentLength: uploadBody.contentLength }
                        : {}),
                    ...(Number.isFinite(normalizedInput.size)
                        ? { sizeHint: normalizedInput.size }
                        : {}),
                },
                normalizedInput.bucketRegion,
                uploadBody,
            );

            const uploadedSize = uploadBody.uploadedSize();
            if (uploadTracker) {
                const currentTrackedSize = Number(uploadTracker.progress ?? 0);
                if (uploadedSize > currentTrackedSize) {
                    uploadTracker.add(uploadedSize - currentTrackedSize);
                }
            }
            if (uploadedSize > normalizedInput.size) {
                await reserve(
                    uploadedSize,
                    Math.max(existingSize!, normalizedInput.size),
                );
            }
            normalizedInput.size = uploadedSize;
            contentHashSha256 = uploadBody.finalizeContentHashSha256
                ? uploadBody.finalizeContentHashSha256()
                : uploadBody.contentHashSha256;
            // `/fs/write` hands its JSON body over as the request.
            if (typeof writeRequest.beforeCommit === 'function') {
                await writeRequest.beforeCommit();
            }

            const createInput = this.#toCreateInput(normalizedInput, objectKey);
            rowsMayExist = true;
            [fsEntry] = await this.#createUploadedEntries([
                { input: createInput, liveKey: existingEntry?.uuid, versionId },
            ]);
            if (!fsEntry) {
                throw new Error('Failed to create entry');
            }
        } catch (error) {
            await this.#deleteFailedUploads(
                [
                    {
                        bucket: normalizedInput.bucket,
                        region: normalizedInput.bucketRegion,
                        key: objectKey,
                        ...(existingEntry ? { versionId } : {}),
                    },
                ],
                rowsMayExist,
            );
            throw error;
        }

        this.#emitFsEvent(
            existingEntry ? 'fs.write.file' : 'fs.create.file',
            fsEntry,
        );

        return {
            fsEntry,
            wasOverwrite: Boolean(existingEntry),
            requestedThumbnail,
            contentHashSha256,
        };
    }

    /**
     * Overwrites a file with an earlier version of itself. All but the
     * thumbnail is kept as it is.
     */
    async restoreVersion(
        userId: number,
        { uuid, path }: FSEntry,
        version: {
            versionId: string;
            size: number;
            contentType: string | null;
        },
        storageAllowanceMax?: number,
    ): Promise<FSEntry> {
        const entry = await this.stores.fsEntry.getEntryByUuidFromPrimary(uuid);
        if (!entry || !entryNamesMatch(entry.path, path)) {
            throw writeTargetChanged();
        }
        const s3 = this.stores.s3Object;
        const at = {
            bucket: s3.resolveBucket(entry.bucket),
            region: s3.resolveRegion(entry.bucketRegion),
            size: version.size,
        };
        // Some stores refuse to copy an object onto its own key.
        const stagingKey = uuidv4();
        const [existingSize] = await this.#freedByOverwrites([entry]);
        const { held: reserved } = await this.#reserveUploadStorage(
            userId,
            [
                {
                    sessionId: stagingKey,
                    path: entry.path,
                    incomingSize: version.size,
                    existingSize: existingSize!,
                    expiresInSeconds: STORE_RESERVATION_SECONDS,
                },
            ],
            storageAllowanceMax,
        );
        const restored: RestoredObject = {
            ...at,
            id: stagingKey,
            key: uuid,
            contentType: version.contentType,
            authorId: actingUserId(),
        };
        let staged: string | undefined;
        let live = false;
        let cleared: Promise<boolean> | undefined;
        try {
            // Before anything is stored, so nothing is left behind if this
            // process stops.
            await this.services.backgroundTasks.invoke(
                RESTORE_TASK,
                restored.id,
                restored,
                {
                    delayMs: Math.ceil(
                        RESTORE_TASK_DELAY_MS +
                            RESTORE_TASK_DELAY_MS_PER_BYTE * at.size,
                    ),
                },
            );
            staged = await s3.copyObjectOfAnySize(
                {
                    sourceBucket: at.bucket,
                    sourceKey: uuid,
                    sourceVersionId: version.versionId,
                    destinationBucket: at.bucket,
                    destinationKey: stagingKey,
                    ...(version.contentType
                        ? { contentType: version.contentType }
                        : {}),
                },
                at.region,
                at.size,
                { partsAtOnce: RESTORE_PARTS_AT_ONCE },
            );
            // The bucket has stopped keeping versions: the bytes the file has
            // now would be lost.
            if (!isKeptVersion(staged)) throw versionsUnavailable();
            const current =
                await this.stores.fsEntry.getEntryByUuidFromPrimary(uuid);
            if (!current || !entryNamesMatch(current.path, path)) {
                throw writeTargetChanged();
            }
            const versionId = await this.#copyObjectOntoKey(
                stagingKey,
                uuid,
                at,
                version.contentType,
                {
                    metadata: { [RESTORE_MARK]: restored.id },
                    partsAtOnce: RESTORE_PARTS_AT_ONCE,
                },
            );
            live = true;
            cleared = this.#deleteVersion(stagingKey, staged, at);
            return await this.#recordRestored(
                entry,
                restored,
                versionId,
                cleared,
            );
        } finally {
            await Promise.all([
                cleared ?? this.#deleteVersion(stagingKey, staged, at),
                live
                    ? this.#settleUploadReservations(reserved)
                    : this.#releaseUploadReservations(reserved),
            ]);
        }
    }

    /**
     * The rest of a restore, its bytes being live. Should the row not be
     * writable now, it is made to describe them a little later. `cleared` says
     * whether the staged copy is gone.
     */
    async #recordRestored(
        entry: FSEntry,
        restored: RestoredObject,
        versionId: string | undefined,
        cleared: Promise<boolean>,
    ): Promise<FSEntry> {
        const noted = this.services.fileVersion.noteWritten([
            { entry, versionId, replaces: true, size: restored.size },
        ]);
        let described: DescribedRestore | null;
        try {
            described = await this.#describeRestored(restored);
        } catch (error) {
            this.#checkRestoredLater(restored, cleared);
            throw error;
        } finally {
            await noted;
        }
        if (!described) {
            throw new HttpError(404, 'File was deleted', {
                legacyCode: 'subject_does_not_exist',
            });
        }
        const { row, changed } = described;
        // A row not written for this restore says nothing about its bytes.
        this.#checkRestoredLater(restored, cleared, changed ? row : undefined);
        if (changed) this.#emitFsEvent('fs.write.file', row);
        return row;
    }

    /**
     * Makes the row of a restored file describe what was restored, wherever the
     * file is by now, for as long as its key holds that: whatever replaces it
     * describes itself. A row still as `written` is left alone. Null, with what
     * was restored gone again, if the file was deleted.
     */
    async #describeRestored(
        restored: RestoredObject,
        written?: FSEntry,
    ): Promise<DescribedRestore | null> {
        const { fsEntry } = this.stores;
        for (let attempt = 1; ; attempt++) {
            try {
                // Before looking at the object: if something replaces it after
                // that, its row changes too, and the update below misses.
                const row = await fsEntry.getEntryByUuidFromPrimary(
                    restored.key,
                );
                if (row && written && sameContentWrite(row, written)) {
                    return { row, changed: false };
                }
                const live = await this.#liveRestored(row, restored);
                if (!row) {
                    if (live) {
                        await this.#deleteVersion(
                            restored.key,
                            live.versionId,
                            restored,
                        );
                    }
                    return null;
                }
                if (!live) return { row, changed: false };
                const updated = await fsEntry.replaceContentIfUnchanged(row, {
                    size: restored.size,
                    metadata: metadataForContent(
                        row.metadata,
                        restored.contentType,
                    ),
                });
                if (updated) {
                    return {
                        row: updated,
                        changed: true,
                        versionId: live.versionId,
                    };
                }
                throw writeTargetChanged();
            } catch (error) {
                if (attempt === RESTORE_ROW_ATTEMPTS) throw error;
                await delay(RESTORE_ROW_RETRY_MS * attempt);
            }
        }
    }

    /** What was restored, while it is what the file's key holds. */
    async #liveRestored(
        row: FSEntry | null,
        { id, key, bucket, region }: RestoredObject,
    ): Promise<ObjectHead | null> {
        const s3 = this.stores.s3Object;
        if (
            row &&
            (s3.resolveBucket(row.bucket) !== bucket ||
                s3.resolveRegion(row.bucketRegion) !== region)
        ) {
            return null;
        }
        try {
            const live = await s3.headObject(bucket, key, region);
            return live.metadata[RESTORE_MARK] === id ? live : null;
        } catch (error) {
            if (isMissingObjectError(error)) return null;
            throw error;
        }
    }

    /**
     * An overwrite whose bytes the restore replaced may write its row after the
     * restore did. Looked at once that has settled, as sizes are. With the
     * staged copy gone too, nothing is left for the restore's task.
     */
    #checkRestoredLater(
        restored: RestoredObject,
        cleared: Promise<boolean>,
        written?: FSEntry,
    ): void {
        setTimeout(async () => {
            try {
                const described = await this.#describeRestored(
                    restored,
                    written,
                );
                if (described?.changed) {
                    this.#emitFsEvent('fs.write.file', described.row);
                }
                if (
                    (await cleared) ||
                    (await this.#deleteVersion(
                        restored.id,
                        undefined,
                        restored,
                    ))
                ) {
                    await this.services.backgroundTasks.cancel(
                        RESTORE_TASK,
                        restored.id,
                    );
                }
            } catch (error) {
                console.warn('[fs] restore left to its task', error);
            }
        }, SIZE_CHECK_DELAY_MS).unref();
    }

    /**
     * A restore that never got as far as cancelling its task. How far it got
     * isn't known, so all that follows its copy is done, maybe again. Failing
     * keeps the task until the staged copy is gone.
     */
    async #finishRestore(
        restored: RestoredObject,
        { state, saveState }: JobRunContext,
    ): Promise<void> {
        const recorded = state === RESTORE_RECORDED;
        if (!recorded) {
            const described = await this.#describeRestored(restored);
            if (described?.changed) {
                const { row, versionId } = described;
                await this.services.fileVersion.noteWritten(
                    [{ entry: row, versionId, replaces: true }],
                    restored.authorId,
                );
                this.#emitFsEvent('fs.write.file', row);
            }
        }
        if (await this.#deleteVersion(restored.id, undefined, restored)) return;
        if (!recorded) await saveState(RESTORE_RECORDED);
        throw new Error('The staged copy of a restore could not be deleted');
    }

    /**
     * Deletes what a refused upload or a restore stored under `key`, by
     * version, so nothing of it is kept. False if some of it may still be
     * there; never throws.
     */
    async #deleteVersion(
        key: string,
        versionId: string | undefined,
        { bucket, region }: { bucket: string; region: string },
    ): Promise<boolean> {
        const s3 = this.stores.s3Object;
        try {
            // A copy that failed may be there all the same.
            const versionIds = versionId
                ? [versionId]
                : (
                      await s3.listObjectVersions(
                          { bucket, objectKey: key },
                          region,
                      )
                  ).versions.map((version) => version.versionId);
            await Promise.all(
                versionIds.map((id) =>
                    s3.deleteObject(bucket, key, region, id),
                ),
            );
            return true;
        } catch (error) {
            console.warn('[fs] stored version left behind', error);
            return false;
        }
    }

    async batchWrites(
        userId: number,
        writeRequests: WriteRequest[],
        storageAllowanceMax?: number,
    ): Promise<WriteResponse[]> {
        if (writeRequests.length === 0) {
            return [];
        }
        const preparedBatch = await this.prepareBatchWrites(
            userId,
            writeRequests.map((writeRequest) => ({
                fileMetadata: writeRequest.fileMetadata,
                thumbnailData: writeRequest.thumbnailData,
                guiMetadata: writeRequest.guiMetadata,
            })),
            storageAllowanceMax,
        );
        await this.assertStorageAllowanceForPreparedBatch(
            preparedBatch,
            undefined,
            storageAllowanceMax,
        );

        const uploadResults = await runWithConcurrencyLimitSettled(
            writeRequests,
            8,
            async (writeRequest, index) => {
                return this.uploadPreparedBatchItem({
                    preparedBatch,
                    itemIndex: index,
                    fileContent: writeRequest.fileContent,
                    encoding: writeRequest.encoding,
                });
            },
        );
        const uploadedItems = uploadResults
            .filter(
                (
                    result,
                ): result is PromiseFulfilledResult<UploadedBatchWriteItem> =>
                    result.status === 'fulfilled',
            )
            .map((result) => result.value);
        const failedUpload = uploadResults.find(
            (result) => result.status === 'rejected',
        );
        if (failedUpload?.status === 'rejected') {
            await this.#cleanupPreparedBatchUploads(
                preparedBatch,
                uploadedItems,
                false,
            );
            throw this.#toError(
                failedUpload.reason,
                'Failed to upload batch write item',
            );
        }

        return this.finalizePreparedBatchWrites(preparedBatch, uploadedItems);
    }

    /** For a batch that failed before any of its rows were written. */
    async cleanupPreparedBatchUploads(
        preparedBatch: PreparedBatchWrite,
        uploadedItems: UploadedBatchWriteItem[],
        failedIndexes: Iterable<number> = [],
    ): Promise<void> {
        await this.#cleanupPreparedBatchUploads(
            preparedBatch,
            uploadedItems,
            false,
            failedIndexes,
        );
    }

    /**
     * Set thumbnails on entries `userId` owns, each result in input order: the
     * updated entry, or why that one failed.
     */
    async updateEntryThumbnails(
        userId: number,
        updates: Array<{ uuid: string; thumbnail: string | null }>,
    ): Promise<PromiseSettledResult<FSEntry>[]> {
        const isValid = ({ uuid }: { uuid: string }) =>
            typeof uuid === 'string' && uuid.length > 0;
        const stored =
            await this.stores.fsEntry.updateEntryThumbnailsByUuidForUser(
                userId,
                updates.filter(isValid),
            );
        let next = 0;
        return updates.map(
            (update): PromiseSettledResult<FSEntry> =>
                isValid(update)
                    ? stored[next++]
                    : {
                          status: 'rejected',
                          reason: new HttpError(
                              400,
                              'Invalid file entry identifier for thumbnail update',
                              { legacyCode: 'bad_request' },
                          ),
                      },
        );
    }

    async getUsersStorageAllowance(
        userId: string | number,
    ): Promise<{ curr: number; max: number; versions?: number }> {
        const numericUserId =
            typeof userId === 'string' ? Number(userId) : userId;
        if (Number.isNaN(numericUserId)) {
            throw new HttpError(400, 'Invalid user id', {
                legacyCode: 'bad_request',
            });
        }
        return this.stores.fsEntry.getUserStorageAllowance(numericUserId);
    }

    // -- Reads -----------------------------------------------------------

    /**
     * List direct children of a directory. Caller is responsible for any ACL
     * check on the parent (usually 'list' mode). Returns entries in the
     * requested sort order.
     */
    async listDirectory(
        parentUid: string,
        options: {
            limit?: number;
            offset?: number;
            sortBy?: 'name' | 'modified' | 'type' | 'size' | null;
            sortOrder?: 'asc' | 'desc' | null;
        } = {},
    ): Promise<FSEntry[]> {
        return this.#withoutClosedAppData(
            await this.stores.fsEntry.listChildren(parentUid, options),
        );
    }

    async listDirectoryPage(
        parentUid: string,
        options: {
            limit?: number;
            cursor?: string | null;
            sortBy?: 'name' | 'modified' | 'type' | 'size' | null;
            sortOrder?: 'asc' | 'desc' | null;
        } = {},
    ): Promise<FSEntryPage> {
        const page = await this.stores.fsEntry.listChildrenPage(
            parentUid,
            options,
        );
        return {
            ...page,
            entries: await this.#withoutClosedAppData(page.entries),
        };
    }

    /** A directory's children in name order, for listings with no paging. */
    async *listDirectoryPages(parentUid: string): AsyncGenerator<FSEntry[]> {
        let cursor: string | undefined;
        do {
            const page = await this.stores.fsEntry.listChildrenPage(parentUid, {
                limit: FSService.LISTING_PAGE_SIZE,
                cursor,
            });
            yield await this.#withoutClosedAppData(page.entries);
            cursor = page.cursor;
        } while (cursor);
    }

    async countDirectory(parentUid: string): Promise<number> {
        return this.stores.fsEntry.countChildren(parentUid);
    }

    /**
     * Cursor-paginated nested listing: descendants of `path` up to `maxDepth`
     * levels deep. Owner-scoped by `userId` + path prefix. Sorts as asked; a
     * `name` sort orders by full path so subtrees stay grouped.
     */
    async listDirectoryTreePage(
        userId: number,
        path: string,
        options: {
            limit?: number;
            offset?: number;
            cursor?: string | null;
            maxDepth: number;
            sortBy?: 'name' | 'modified' | 'type' | 'size' | null;
            sortOrder?: 'asc' | 'desc' | null;
        },
    ): Promise<FSEntryPage> {
        const page = await this.stores.fsEntry.listDescendantsPage(
            userId,
            path,
            options,
        );
        return {
            ...page,
            entries: await this.#withoutClosedAppData(page.entries),
        };
    }

    /**
     * `entries` less another app's closed AppData, root included, when an app
     * lists: a home or AppData listing reaches into every app's AppData.
     */
    async #withoutClosedAppData(entries: FSEntry[]): Promise<FSEntry[]> {
        const app = (Context.get('actor') as Actor | undefined)?.effectiveApp;
        if (!app) return entries;
        const closed = await closedAppDataOwners(
            this.stores.app,
            entries.map((entry) => entry.path),
            app.uid,
        );
        if (closed.size === 0) return entries;
        return entries.filter(
            (entry) => !closed.has(appDataOwnerOf(entry.path) ?? ''),
        );
    }

    async countDirectoryTree(
        userId: number,
        path: string,
        maxDepth: number,
    ): Promise<number> {
        return this.stores.fsEntry.countDescendantsToDepth(
            userId,
            path,
            maxDepth,
        );
    }

    /**
     * Search by file name for a user. Linear-scan with LIKE — cheap for typical
     * library sizes, revisit if we need full-text.
     *
     * `pathScope` restricts results to entries at or under that path.
     * App-under-user callers pass their AppData root so search can't leak paths
     * the actor isn't allowed to read.
     */
    async searchByName(
        userId: number,
        query: string,
        limit = 200,
        pathScope?: string,
    ): Promise<FSEntry[]> {
        return this.stores.fsEntry.searchByNameForUser(
            userId,
            query,
            limit,
            pathScope,
        );
    }

    /**
     * Recursively compute total byte size under a directory. Called on demand
     * from `stat` when the client asks for `size: true`. See the repository
     * method for the perf caveat — this is O(descendants) and should get a
     * materialized counter eventually.
     */
    async getSubtreeSize(userId: number, path: string): Promise<number> {
        return this.stores.fsEntry.getSubtreeSize(userId, path);
    }

    /**
     * Stream bytes of a file entry from S3. The returned stream is a Node
     * Readable; caller pipes it into the HTTP response and emits metering once
     * the stream ends. Honours HTTP Range when provided.
     *
     * Throws 400 if the entry isn't a file, 500 if the entry has no backing
     * bucket (should never happen for real files).
     *
     * `announce` is for a caller serving the file to whoever asked for it: the
     * read is emitted as `fs.read.file`.
     */
    async readContent(
        entry: FSEntry,
        options: { range?: string; announce?: boolean } = {},
    ): Promise<{
        body: Readable;
        contentLength: number | null;
        contentType: string | null;
        contentRange: string | null;
        etag: string | null;
        lastModified: Date | null;
    }> {
        if (entry.isDir) {
            throw new HttpError(400, 'Cannot read content of a directory', {
                legacyCode: 'bad_request',
            });
        }
        if (entry.isSymlink || entry.isShortcut) {
            // Caller should resolve the link target before calling readContent.
            throw new HttpError(
                400,
                'Cannot read content of a symlink or shortcut directly',
                { legacyCode: 'shortcut_target_not_found' },
            );
        }
        // Empty files (created via `touch`/`createNonFileEntry` with kind
        // 'empty-file') have no backing S3 object — `bucket` is null. Reading
        // one would throw NoSuchKey and, worse, trip #handleGhostFile, which
        // deletes the entry as if it were an orphan. Return an empty stream
        // instead. (A real file whose object is genuinely missing keeps a
        // non-null bucket, so it still falls through to the ghost path below.)
        if (hasNoBackingS3Object(entry)) {
            if (options.announce) this.announceRead(entry);
            return {
                body: Readable.from([]),
                contentLength: 0,
                contentType: null,
                contentRange: null,
                etag: null,
                lastModified: entry.modified
                    ? new Date(entry.modified * 1000)
                    : null,
            };
        }
        const objectKey = entry.uuid;
        try {
            const content = await this.stores.s3Object.getObjectStream(
                {
                    bucket: this.stores.s3Object.resolveBucket(entry.bucket),
                    objectKey,
                    // The store refuses every range on a zero-byte object.
                    range: entry.size === 0 ? undefined : options.range,
                },
                this.stores.s3Object.resolveRegion(entry.bucketRegion),
            );
            if (options.announce) this.announceRead(entry);
            return content;
        } catch (err) {
            if (isMissingObjectError(err)) {
                await this.#handleGhostFile(entry, objectKey);
                throw new HttpError(404, 'File contents are missing', {
                    legacyCode: 'subject_does_not_exist',
                    cause: err,
                    // No path: a recipient addresses this entry by uuid.
                    fields: {
                        uid: entry.uuid,
                    },
                });
            }
            // Range starts at or past the end of the object.
            if (isInvalidRangeError(err)) {
                throw new HttpError(416, 'Requested range not satisfiable', {
                    legacyCode: 'bad_request',
                    cause: err,
                });
            }
            throw err;
        }
    }

    /** Says someone was served the file's content. */
    announceRead(entry: FSEntry): void {
        this.#announce('fs.read.file', { node: entry, entry, uid: entry.uuid });
    }

    /** Emit on the internal bus only: not a change anyone subscribes to. */
    #announce<T extends EventKey>(key: T, data: EventMap[T]): void {
        try {
            this.clients.event.emit(key, data, {});
        } catch (err) {
            console.warn('[fs] event emit failed', key, err);
        }
    }

    // Only a second, definitive not-found from the entry's own recorded
    // location removes it — a spurious miss elsewhere must not destroy data.
    async #isObjectConfirmedMissing(
        entry: FSEntry,
        objectKey: string,
    ): Promise<boolean> {
        if (!entry.bucket || !entry.bucketRegion) return false;
        try {
            await this.stores.s3Object.headObjectSize(
                entry.bucket,
                objectKey,
                entry.bucketRegion,
            );
            return false;
        } catch (error) {
            return isMissingObjectError(error);
        }
    }

    // Called after NoSuchKey against an entry the DB still has. Confirm at
    // the entry's own recorded location before deleting the row (and
    // emitting fs.remove.node) — best-effort: the caller must not fail
    // because cleanup failed.
    async #handleGhostFile(entry: FSEntry, objectKey: string): Promise<void> {
        const confirmed = await this.#isObjectConfirmedMissing(
            entry,
            objectKey,
        );
        console.error('prodfsv2 ghost fsentry — backing S3 object missing', {
            userId: entry.userId,
            uuid: entry.uuid,
            path: entry.path,
            bucket: entry.bucket,
            bucketRegion: entry.bucketRegion,
            objectKey,
            removed: confirmed,
        });
        if (!confirmed) return;
        try {
            await this.remove(entry.userId, { entry, systemInitiated: true });
        } catch (cleanupErr) {
            console.error(
                'prodfsv2 ghost fsentry cleanup failed',
                { uuid: entry.uuid },
                cleanupErr,
            );
        }
    }

    // -- Mutation: mkdir / touch / rename / mkshortcut ---------

    /**
     * Resolve a free child name under `parentEntry` by appending ` (N)` when
     * `name` already exists. Mirrors the deduping convention used by
     * `#findDedupedPath` but operates on the parent+name shape.
     */
    async #findDedupedName(
        parentEntry: Pick<FSEntry, 'path'>,
        name: string,
    ): Promise<string> {
        const repo = this.stores.fsEntry;
        const parentPath = parentEntry.path;
        const ext = pathPosix.extname(name);
        const base = pathPosix.basename(name, ext);
        for (let suffix = 1; suffix < 100_000; suffix++) {
            const candidate = `${base} (${suffix})${ext}`;
            const candidatePath =
                parentPath === '/'
                    ? `/${candidate}`
                    : `${parentPath}/${candidate}`;
            const existing = await repo.getEntryByPath(candidatePath, {
                foldedNames: true,
            });
            if (!existing) return candidate;
        }
        throw new HttpError(
            500,
            'Could not dedupe name within 100000 attempts',
            { legacyCode: 'internal_error' },
        );
    }

    /**
     * Resolve or create a parent directory for a given target path. Returns the
     * parent entry. Throws 400 synchronously if the path has no parent (root),
     * and rejects with 404 when parents are missing and create is disabled.
     */
    #resolveOrCreateParent(
        userId: number,
        targetPath: string,
        createMissingParents: boolean,
    ): Promise<FSEntry> {
        const normalized = targetPath.trim();
        if (normalized === '/')
            throw new HttpError(400, 'Cannot operate on root', {
                legacyCode: 'bad_request',
            });
        const parentPath = pathPosix.dirname(normalized);
        if (parentPath === '/')
            throw new HttpError(400, 'Cannot operate at root', {
                legacyCode: 'bad_request',
            });
        return this.stores.fsEntry.resolveParentDirectory(
            userId,
            parentPath,
            createMissingParents,
        );
    }

    /**
     * Create a directory at `path`. Options:
     *
     * - Overwrite: if a non-directory exists, remove it and create dir
     * - DedupeName: if conflict, append ` (N)`
     * - CreateMissingParents: create intermediate dirs
     *
     * Returns the created (or existing-on-dedupe-false-no-conflict) entry.
     */
    async mkdir(
        userId: number,
        input: {
            path: string;
            overwrite?: boolean;
            dedupeName?: boolean;
            createMissingParents?: boolean;
            thumbnail?: string | null;
            /** Server-only: the caller checked that `actor` may set this app up. */
            provisionsAppData?: boolean;
        },
    ): Promise<FSEntry> {
        const targetPath = input.path.trim();
        if (!input.provisionsAppData) {
            await this.#assertCreatesNoForeignAppData(targetPath);
        }
        const parentLookup = this.#resolveOrCreateParent(
            userId,
            targetPath,
            !!input.createMissingParents,
        );
        // Looked up alongside the parent, but awaited after it so the parent's
        // error still comes first. A target whose parent is still being created
        // reads as missing; a concurrent create lands in the unique-violation
        // handler below.
        const existingLookup = awaitLater(
            this.stores.fsEntry.getEntryByPath(targetPath, {
                foldedNames: true,
            }),
        );
        const parent = await parentLookup;

        let name = pathPosix.basename(targetPath);
        const existing = await this.#overwriteOccupant(
            targetPath,
            await existingLookup,
            input.overwrite,
        );
        if (
            existing &&
            holdsFoldedName(existing, childPath(parent.path, name))
        ) {
            if (!input.dedupeName) throw foldedNameConflict(name);
            name = await this.#findDedupedName(parent, name);
        } else if (existing) {
            if (existing.isDir) {
                if (input.dedupeName) {
                    name = await this.#findDedupedName(parent, name);
                } else {
                    // A directory already exists at path: idempotent success.
                    return existing;
                }
            } else if (input.overwrite) {
                // Remove the non-directory occupant then create the dir.
                await this.remove(userId, {
                    entry: existing,
                    recursive: false,
                });
            } else if (input.dedupeName) {
                name = await this.#findDedupedName(parent, name);
            } else {
                throw new HttpError(
                    409,
                    `An entry named \`${name}\` already exists`,
                    { legacyCode: 'conflict' },
                );
            }
        }

        let created: FSEntry;
        try {
            created = await this.stores.fsEntry.createNonFileEntry({
                parent,
                name,
                kind: 'directory',
                thumbnail: input.thumbnail ?? null,
            });
        } catch (err) {
            // Concurrent mkdir race: another caller inserted the same
            // (parent_id, name) between our existence check above and the
            // INSERT, tripping the unique key. mkdir on an existing dir is
            // documented as idempotent — re-fetch and return the winner if
            // it's a directory; otherwise surface the same 409 the pre-INSERT
            // check would have produced.
            if (!isUniqueViolation(err)) throw err;
            const insertedPath =
                parent.path === '/' ? `/${name}` : `${parent.path}/${name}`;
            // The dup violation proves the primary holds a row, which a
            // lagging replica may not show or may show as a removed one.
            const raced = await this.stores.fsEntry.getEntryByPath(
                insertedPath,
                { primary: true, foldedNames: true },
            );
            if (raced && holdsFoldedName(raced, insertedPath)) {
                throw foldedNameConflict(name);
            }
            if (raced?.isDir) return raced;
            if (raced) {
                throw new HttpError(
                    409,
                    `An entry named \`${name}\` already exists`,
                    { legacyCode: 'conflict' },
                );
            }
            throw err;
        }
        this.#emitFsEvent('fs.create.directory', created);
        return created;
    }

    /**
     * Touch: create an empty file at `path` if missing; otherwise bump
     * timestamps.
     */
    async touch(
        userId: number,
        input: {
            path: string;
            setAccessed?: boolean;
            setModified?: boolean;
            setCreated?: boolean;
            createMissingParents?: boolean;
        },
    ): Promise<FSEntry> {
        const targetPath = input.path.trim();
        await this.#assertCreatesNoForeignAppData(targetPath);
        const parent = await this.#resolveOrCreateParent(
            userId,
            targetPath,
            !!input.createMissingParents,
        );
        const name = pathPosix.basename(targetPath);
        const existing = await this.stores.fsEntry.getEntryByPath(targetPath, {
            foldedNames: true,
        });
        if (
            existing &&
            holdsFoldedName(existing, childPath(parent.path, name))
        ) {
            throw foldedNameConflict(name);
        }
        if (existing) {
            const touched = await this.stores.fsEntry.touchEntryTimestamps(
                existing.uuid,
                {
                    setAccessed: input.setAccessed,
                    setModified: input.setModified,
                    setCreated: input.setCreated,
                },
            );
            if (input.setModified) {
                this.services.fileSearch?.noteChanged(touched.userId, [
                    touched,
                ]);
            }
            return touched;
        }
        const created = await this.stores.fsEntry.createNonFileEntry({
            parent,
            name,
            kind: 'empty-file',
        });
        this.#emitFsEvent('fs.create.file', created);
        return created;
    }

    /**
     * Rename an entry in place. The name changes and path rewrites; if the
     * entry is a directory, descendant paths are rewritten too.
     */
    async rename(
        userId: number,
        entry: FSEntry,
        newName: string,
    ): Promise<FSEntry> {
        this.#assertNotUserRoot(entry, 'rename');
        await this.#assertCanRename(entry, userId);
        this.#assertUsableName(newName);
        if (entry.name === newName) return entry;
        const newPath = childPath(pathPosix.dirname(entry.path), newName);
        this.#assertAppDataStays(entry.path, newPath);
        await this.#assertCrossAppDeleteAllowed(entry, 'rename');

        // Reject if another entry already owns the target path.
        const collision = await this.stores.fsEntry.getEntryByPath(newPath, {
            foldedNames: true,
        });
        const taken = (name: string) =>
            new HttpError(409, `An entry named \`${name}\` already exists`, {
                legacyCode: 'conflict',
            });
        if (collision && collision.uuid !== entry.uuid) {
            throw taken(
                holdsFoldedName(collision, newPath) ? collision.name : newName,
            );
        }

        let updated: FSEntry;
        try {
            updated = await this.stores.fsEntry.updateEntry(entry.uuid, {
                name: newName,
                path: newPath,
            });
        } catch (err) {
            // Taken after the probe, or by a sibling it can't see through
            // another spelling of the folder's path.
            if (isUniqueViolation(err)) throw taken(newName);
            throw err;
        }

        if (entry.isDir) {
            await this.stores.fsEntry.updatePathPrefixForUser(
                entry.userId,
                entry.path,
                newPath,
                undefined,
                entry.uuid,
            );
        }
        this.#emitFsEvent(
            'fs.rename',
            updated,
            {
                old_name: entry.name,
                new_name: newName,
                old_path: entry.path,
                new_path: newPath,
            },
            { path: entry.path },
        );
        return updated;
    }

    /**
     * Create a shortcut pointing at `target`. Shortcuts are FS entries with
     * `is_shortcut = 1` and `shortcut_to = target.id`.
     */
    async mkshortcut(
        userId: number,
        input: {
            parent: FSEntry;
            name: string;
            target: FSEntry;
            dedupeName?: boolean;
        },
    ): Promise<FSEntry> {
        let name = input.name;
        this.#assertUsableName(name);
        const childPath =
            input.parent.path === '/'
                ? `/${name}`
                : `${input.parent.path}/${name}`;
        await this.#assertCreatesNoForeignAppData(childPath);
        const collision = await this.stores.fsEntry.getEntryByPath(childPath, {
            foldedNames: true,
        });
        if (collision) {
            if (input.dedupeName) {
                name = await this.#findDedupedName(input.parent, name);
            } else {
                throw new HttpError(
                    409,
                    `An entry named \`${name}\` already exists`,
                    { legacyCode: 'conflict' },
                );
            }
        }
        const created = await this.stores.fsEntry.createNonFileEntry({
            parent: input.parent,
            name,
            kind: 'shortcut',
            shortcutTo: input.target.id,
        });
        this.#emitFsEvent('fs.create.shortcut', created);
        return created;
    }

    // -- Mutation: remove / move / copy ---------------------------------

    /**
     * Delete, move, and rename all ask ACL for `fs:write`, which cannot tell
     * them apart from an ordinary write — so the delete class is enforced here
     * instead, at the only choke point both FS controllers and the `/batch`
     * dispatcher go through.
     *
     * Reads the actor from context: these methods take a `userId`, not an
     * actor, and a caller with no actor (provisioning, internal mkdir, the
     * system actor) is unaffected.
     *
     * A home or `AppData` folder takes every app's folder below it along, so
     * each other app found there needs the delete class too. That listing reads
     * the primary, so a folder the replica lacks still counts. `carryVerb`
     * (move, rename) also refuses closed AppData from the same listing.
     */
    async #assertCrossAppDeleteAllowed(
        entry: FSEntry,
        carryVerb?: string,
    ): Promise<void> {
        const actor = Context.get('actor') as Actor | undefined;
        if (!actor) return;
        // The app the caller acts as, not the one it carries directly: a token
        // actor has no `app` of its own and would skip the guard.
        const app = actor.effectiveApp;
        if (!app) return;
        const username = actor.user?.username;
        const forbidden = () =>
            new HttpError(403, 'Forbidden', { legacyCode: 'forbidden' });

        const targetAppUid = username
            ? foreignAppDataOwner(entry.path, username, app.uid)
            : null;
        if (targetAppUid) {
            const granted = await this.services.permission.check(
                actor,
                appDataPermission(targetAppUid, 'fs', 'delete'),
            );
            if (!granted) throw forbidden();
            return;
        }

        const ownTree = !!username && entry.path.split('/')[1] === username;
        if (!ownTree && !carryVerb) return;
        for await (const page of appDataFolderPages(
            this.stores.fsEntry,
            entry,
            { primary: true },
        )) {
            const owners = new Set<string>();
            for (const child of ownTree ? page : []) {
                const uid = foreignAppDataOwner(child.path, username!, app.uid);
                if (uid) owners.add(uid);
            }
            const [granted, closed] = await Promise.all([
                owners.size > 0
                    ? this.services.permission.checkMany(
                          actor,
                          [...owners].map((uid) =>
                              appDataPermission(uid, 'fs', 'delete'),
                          ),
                      )
                    : null,
                carryVerb
                    ? closedAppDataOwners(
                          this.stores.app,
                          page.map((child) => child.path),
                          app.uid,
                      )
                    : null,
            ]);
            if (granted && [...granted.values()].some((allowed) => !allowed)) {
                throw forbidden();
            }
            if (closed && closed.size > 0) {
                throw carriesClosedAppDataError(carryVerb!);
            }
        }
    }

    /**
     * A name has to be one path segment. Rename, move and copy all splice the
     * caller's name straight into the parent's path, so a slash or a `.`/`..`
     * segment would name a row outside the directory the caller was authorized
     * against — and `move` into the owner's Trash is authorized without a write
     * check on the destination at all.
     */
    #assertUsableName(name: string): void {
        if (typeof name !== 'string' || name.trim().length === 0)
            throw new HttpError(400, 'Name cannot be empty', {
                legacyCode: 'bad_request',
            });
        if (name.includes('/'))
            throw new HttpError(400, 'Name cannot contain a slash', {
                legacyCode: 'bad_request',
            });
        if (name === '.' || name === '..')
            throw new HttpError(400, 'Name cannot be `.` or `..`', {
                legacyCode: 'bad_request',
            });
    }

    /**
     * A home's name is the account's username, and ACL authorizes by matching
     * the first path segment against it — so a root free to be renamed or moved
     * can be parked on a name another account later claims, leaving two trees
     * at one path. `renameUserHome` is the only writer of a home's name.
     *
     * Both parent columns have to be NULL: `parent_uid` alone is NULL on legacy
     * rows that only ever carried `parent_id`.
     */
    #assertNotUserRoot(entry: FSEntry, verb: string): void {
        if (entry.parentUid === null && entry.parentId === null) {
            throw new HttpError(
                403,
                `Cannot ${verb} a home directory — its name follows the account username.`,
                { legacyCode: 'forbidden' },
            );
        }
    }

    /**
     * An AppData root's name is its app's uid, launch adopts whatever directory
     * holds that name, and grants on an entry follow it when it moves. So only
     * the account itself, in its own home, may rename or move a root or the
     * AppData folder, or put an entry in the place of either.
     */
    #assertAppDataStays(...paths: string[]): void {
        const held = paths.filter(
            (path) => isAppDataRootPath(path) || isAppDataFolderPath(path),
        );
        if (held.length === 0) return;
        const actor = Context.get('actor') as Actor | undefined;
        if (!actor || isSystemActor(actor)) return;
        const username = actor.user?.username;
        if (
            isAccountContext(actor) &&
            held.every((path) => path.split('/')[1] === username)
        ) {
            return;
        }
        throw new HttpError(
            403,
            'Only the account owner can rename or move AppData folders',
            { legacyCode: 'forbidden' },
        );
    }

    /**
     * Creating at `paths`: an app may not create inside another app's closed
     * AppData, its root included, and anyone else may put an entry in a root's
     * place only as {@link FSService.#assertAppDataStays} allows.
     */
    async #assertCreatesNoForeignAppData(...paths: string[]): Promise<void> {
        const app = (Context.get('actor') as Actor | undefined)?.effectiveApp;
        if (!app) {
            return this.#assertAppDataStays(...paths.filter(isAppDataRootPath));
        }
        const closed = await closedAppDataOwners(
            this.stores.app,
            paths,
            app.uid,
        );
        if (closed.size === 0) return;
        throw new HttpError(
            403,
            "Cannot create an item in another app's private data",
            { legacyCode: 'forbidden' },
        );
    }

    /** An app may not carry another app's closed AppData out of AppData. */
    async #assertCarriesNoClosedAppData(
        source: FSEntry,
        verb: string,
    ): Promise<void> {
        const app = (Context.get('actor') as Actor | undefined)?.effectiveApp;
        if (!app) return;
        if (await carriesClosedAppData(this.stores, source, app.uid)) {
            throw carriesClosedAppDataError(verb);
        }
    }

    /**
     * Only the account moving within its own tree (source _and_ destination
     * both its own) may set these freely; anyone else gets them stripped, or
     * recomputed from the entry if landing in the owner's Trash.
     */
    #reconcileTrashMetadata(
        source: FSEntry,
        destinationParent: FSEntry,
        newMetadata: Record<string, unknown> | null | undefined,
    ): Record<string, unknown> | null | undefined {
        const actor = Context.get('actor') as Actor | undefined;
        const isOwner =
            !actor ||
            (isAccountContext(actor) &&
                actor.user?.id === source.userId &&
                actor.user?.id === destinationParent.userId);
        if (isOwner) return newMetadata;

        const effective =
            newMetadata !== undefined
                ? newMetadata
                : this.#parseStoredMetadata(source.metadata);

        if (!isOwnersTrash(source, destinationParent)) {
            if (
                !effective ||
                typeof effective !== 'object' ||
                !CLIENT_TRASH_METADATA_KEYS.some((key) => key in effective)
            ) {
                return newMetadata;
            }
            const cleaned = { ...effective };
            for (const key of CLIENT_TRASH_METADATA_KEYS) {
                delete cleaned[key];
            }
            return cleaned;
        }

        const base =
            effective && typeof effective === 'object' ? effective : {};
        return {
            ...base,
            original_path: source.path,
            original_name: source.name,
            trashed_ts: Math.round(Date.now() / 1000),
        };
    }

    /** Parses stored metadata back into a record, or null if it isn't one. */
    #parseStoredMetadata(
        metadata: string | null,
    ): Record<string, unknown> | null {
        if (!metadata) return null;
        try {
            const parsed = JSON.parse(metadata);
            return parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : null;
        } catch {
            return null;
        }
    }

    /**
     * A FILE shared directly with you is renameable with `write` on it — the
     * name is the file's own, and rename stays in place. A folder's name is
     * structure the owner's whole subtree hangs off, so folders (and anything
     * reached inside a shared folder) go by the parent-write restructure rule
     * instead.
     */
    async #assertCanRename(entry: FSEntry, userId: number): Promise<void> {
        if (entry.userId !== userId && !entry.isDir) {
            const actor = Context.get('actor') as Actor | undefined;
            if (actor) {
                const allowed = await this.services.acl.check(
                    actor,
                    this.services.acl.fsDescriptor(entry.path),
                    'write',
                );
                if (allowed) return;
            }
        }

        await this.#assertCanRestructure(entry, userId);
    }

    /**
     * Move and delete are authorized by `write` on the parent, not on the entry
     * — which is what lets a share recipient reorganize inside a shared folder
     * without reaching the shared folder itself.
     */
    async #assertCanRestructure(entry: FSEntry, userId: number): Promise<void> {
        if (entry.userId === userId) return;

        const actor = Context.get('actor') as Actor | undefined;
        const parentPath = pathPosix.dirname(entry.path);
        if (actor && parentPath !== '/') {
            const allowed = await this.services.acl.check(
                actor,
                this.services.acl.fsDescriptor(parentPath),
                'write',
            );
            if (allowed) return;
        }

        throw new HttpError(
            403,
            'Cannot restructure an entry owned by another user',
            { legacyCode: 'forbidden' },
        );
    }

    /**
     * An app moves its user's entry by `write` on the folder it leaves, not on
     * the entry alone. Trashing is exempt: it is a delete, which an app may do
     * to an entry it was granted.
     */
    async #assertAppCanMoveOut(
        source: FSEntry,
        destinationParent: FSEntry,
        userId: number,
    ): Promise<void> {
        // Another user's entry went by the parent in `#assertCanRestructure`.
        if (source.userId !== userId) return;
        const actor = Context.get('actor') as Actor | undefined;
        if (!actor?.effectiveApp || isOwnersTrash(source, destinationParent)) {
            return;
        }
        const allowed = await this.services.acl.check(
            actor,
            this.services.acl.fsDescriptor(pathPosix.dirname(source.path)),
            'write',
        );
        if (allowed) return;
        throw new HttpError(
            403,
            'Moving an item requires write access to the folder it is in',
            { legacyCode: 'forbidden' },
        );
    }

    /**
     * Remove an entry. For directories, descendants are walked and removed
     * (both DB rows and S3 objects). Emits `fs.remove.node` once per removed
     * entry, after its row is deleted, so listeners can clean up side state,
     * and `fs.remove.root` once for the call.
     *
     * The caller checks `write` on the entry; the parent check that governs
     * restructuring is enforced here.
     */
    async remove(
        userId: number,
        input: {
            entry: FSEntry;
            recursive?: boolean;
            descendantsOnly?: boolean;
            /**
             * Set by internal repair (ghost-fsentry cleanup), which runs during
             * an unrelated caller's read and is not that caller's action —
             * otherwise the guard refuses it and the orphan is never reaped.
             */
            systemInitiated?: boolean;
        },
    ): Promise<void> {
        const { entry } = input;
        if (!input.systemInitiated) {
            // Emptying a home leaves it in place; only removing it is refused.
            if (!input.descendantsOnly) {
                this.#assertNotUserRoot(entry, 'delete');
            }
            await this.#assertCrossAppDeleteAllowed(entry);
        }
        await this.#assertCanRestructure(entry, userId);

        // What is left above a removed entry, read at most once for the whole
        // subtree and only if a subscriber needs it.
        const survivors = this.#memoizedChain(
            input.descendantsOnly ? entry.path : pathPosix.dirname(entry.path),
        );

        if (entry.isDir) {
            if (!input.recursive) {
                if (await this.stores.fsEntry.hasChildren(entry)) {
                    throw new HttpError(409, 'Directory is not empty', {
                        legacyCode: 'conflict',
                    });
                }
            } else if (input.descendantsOnly && this.#isOwnTrash(entry)) {
                await this.#emptyTrash(entry);
            } else {
                await this.#removeDescendants(entry, {
                    survivors,
                    includeRoot: !input.descendantsOnly,
                });
            }

            if (!input.descendantsOnly) {
                // A recursive removal took the directory with its contents.
                if (!input.recursive) {
                    await this.stores.fsEntry.deleteEntry(entry);
                }
                this.#emitRemoveEvents([entry], survivors);
            }
            this.#announceRemoval(entry, input);
            return;
        }

        // File / shortcut / symlink: delete backing S3 object (if any) then the row.
        if (
            entry.bucket &&
            entry.bucketRegion &&
            !entry.isShortcut &&
            !entry.isSymlink
        ) {
            try {
                await this.stores.s3Object.deleteObject(
                    entry.bucket,
                    entry.uuid,
                    entry.bucketRegion,
                );
            } catch (err) {
                console.warn(`[fs] could not delete object ${entry.uuid}`, err);
                throw storageRemovalFailed(1);
            }
        }
        await this.stores.fsEntry.deleteEntry(entry);
        this.#emitRemoveEvents([entry], survivors);
        this.#announceRemoval(entry, input);
    }

    #announceRemoval(
        entry: FSEntry,
        input: { descendantsOnly?: boolean; systemInitiated?: boolean },
    ): void {
        if (input.systemInitiated) return;
        this.#announce('fs.remove.root', {
            node: entry,
            entry,
            uid: entry.uuid,
            contentsOnly: entry.isDir && !!input.descendantsOnly,
        });
    }

    /** Whether `entry` is its owner's top-level Trash. */
    #isOwnTrash(entry: FSEntry): boolean {
        return isOwnersTrash(entry, entry);
    }

    /**
     * Empty a Trash without deleting its contents in the request: they move
     * into a purge root, out of every listing, and a background task deletes
     * them from there.
     */
    async #emptyTrash(trash: FSEntry): Promise<void> {
        const { fsEntry } = this.stores;
        const tasks = this.services.backgroundTasks;
        if (!(await fsEntry.hasChildren(trash))) return;
        const root = await fsEntry.createPurgeRoot(trash.userId);
        const purge = { rootUid: root.uuid };
        // Queued before anything moves, so nothing moved is left without a
        // purge if this request dies part-way.
        await tasks.invoke(PURGE_TASK, root.uuid, purge, {
            delayMs: PURGE_HOLD_MS,
        });
        await fsEntry.moveChildrenToPurgeRoot(trash, root);
        // An entry trashed during the move stayed behind. It moves before the
        // purge starts, which deletes an empty root.
        if (await fsEntry.hasChildren(trash)) {
            await fsEntry.moveChildrenToPurgeRoot(trash, root);
        }
        await tasks.invoke(PURGE_TASK, root.uuid, purge);
    }

    /** Delete a purge root and everything in it. Done if it is already gone. */
    async #purge(rootUid: string, signal: AbortSignal): Promise<void> {
        const root =
            await this.stores.fsEntry.getEntryByUuidFromPrimary(rootUid);
        if (!root || !isPurgeRoot(root)) return;
        const removed = await this.#removeDescendants(root, {
            survivors: this.#memoizedChain(root.path),
            proceed: async () => !signal.aborted,
            fromPrimary: true,
            includeRoot: true,
        });
        if (!removed) signal.throwIfAborted();
    }

    /**
     * Delete a directory's contents a page at a time, leaves first, so neither
     * memory nor a single statement grows with the subtree: a page's files go
     * as it is read, a directory once everything under it has. With `proceed`,
     * each batch is deleted only while it answers true; false if it stopped.
     * Without `survivors`, no `fs.remove.node` is emitted. `includeRoot`
     * deletes the directory too, whose own event is the caller's.
     *
     * An entry whose object could not be deleted is kept, as is every directory
     * above it, and the call throws once the walk is done.
     */
    async #removeDescendants(
        root: FSEntry,
        options: {
            survivors?: () => Promise<AncestorChain>;
            proceed?: () => Promise<boolean>;
            fromPrimary?: boolean;
            includeRoot?: boolean;
        } = {},
    ): Promise<boolean> {
        try {
            let kept = await this.#removeDescendantsPass(
                root,
                options,
                options.fromPrimary ?? false,
            );
            // A walk misses rows written behind it, and a replica's also those
            // written just before it; the directories holding them are kept.
            const rewalks = options.fromPrimary ? 0 : REMOVAL_REWALKS;
            for (let i = 0; kept > 0 && i < rewalks; i++) {
                kept = await this.#removeDescendantsPass(root, options, true);
            }
            if (kept > 0) throw storageRemovalFailed(kept);
            return true;
        } catch (err) {
            if (err instanceof RemovalStopped) return false;
            throw err;
        }
    }

    /** One walk of `#removeDescendants`. Returns how many entries it kept. */
    async #removeDescendantsPass(
        root: FSEntry,
        options: {
            survivors?: () => Promise<AncestorChain>;
            proceed?: () => Promise<boolean>;
            includeRoot?: boolean;
        },
        fromPrimary: boolean,
    ): Promise<number> {
        const { survivors, proceed, includeRoot } = options;
        // Directories that still hold something, by uuid.
        const occupied = new Set<string>();
        let kept = 0;
        const removeEntries = async (entries: FSEntry[]) => {
            if (entries.length === 0) return;
            if (proceed && !(await proceed())) throw new RemovalStopped();
            // S3 objects are batched per bucket+region.
            const undeleted = await this.#removeDescendantsStorage(entries);
            // Without events, nothing else deletes their thumbnails.
            if (!survivors) {
                for (const uuid of await this.#discardThumbnails(
                    entries.filter((entry) => !undeleted.has(entry.uuid)),
                )) {
                    undeleted.add(uuid);
                }
            }
            // A directory the walk emptied can still hold a row linked only
            // the other way, which deleting it would cascade over.
            const held = await this.stores.fsEntry.withChildren(
                entries.filter((entry) => entry.isDir),
                root,
            );
            const removable: FSEntry[] = [];
            for (const entry of entries) {
                if (
                    undeleted.has(entry.uuid) ||
                    occupied.has(entry.uuid) ||
                    held.has(entry.id)
                ) {
                    kept += 1;
                    if (entry.parentUid) occupied.add(entry.parentUid);
                } else {
                    removable.push(entry);
                }
            }
            await this.stores.fsEntry.deleteEntries(removable);
            if (survivors) this.#emitRemoveEvents(removable, survivors);
        };
        await this.walkSubtree(
            root,
            async (page) => {
                await removeEntries(page.filter((entry) => !entry.isDir));
                return page.filter((entry) => entry.isDir);
            },
            removeEntries,
            fromPrimary,
        );
        if (!includeRoot || kept > 0) return kept;
        // Its row delete would cascade over entries whose objects are stored.
        if (await this.stores.fsEntry.hasChildren(root)) return 1;
        if (proceed && !(await proceed())) throw new RemovalStopped();
        await this.stores.fsEntry.deleteEntry(root);
        return 0;
    }

    /**
     * Delete `/<user>/AppData/<app-uid>` once the user removed the app with its
     * data. Stops if the user authorizes the app again, so files written after
     * that are kept. A failure is logged, not retried.
     */
    async #removeUninstalledAppData(
        userId: number,
        appUid: string,
    ): Promise<void> {
        if (!userId || !appUid || ['.', '..'].includes(appUid)) return;
        if (appUid.includes('/')) return;
        try {
            const username = (await this.stores.user.getById(userId))?.username;
            if (!username) return;
            const path = appDataRootPath(username, appUid);
            const root = await this.stores.fsEntry.getEntryByPath(path, {
                lineage: false,
                skipCache: true,
            });
            // The path column's collation also matches other spellings.
            if (!root?.isDir || root.path !== path || root.userId !== userId)
                return;
            if (await this.#subtreeHostsContent(root)) {
                console.warn(
                    `[fs] kept uninstalled app data at ${path}: it hosts a site or worker`,
                );
                return;
            }

            const appId = (await this.stores.app.getByUid(appUid))?.id;
            const stillUninstalled = async () =>
                typeof appId !== 'number' ||
                (
                    await this.stores.permission.listUserAppPermsFromPrimary(
                        userId,
                        appId,
                    )
                ).length === 0;
            if (!(await stillUninstalled())) return;

            const survivors = this.#memoizedChain(pathPosix.dirname(path));
            const removed = await this.#removeDescendants(root, {
                survivors,
                proceed: stillUninstalled,
                includeRoot: true,
            });
            if (removed) this.#emitRemoveEvents([root], survivors);
        } catch (err) {
            console.warn('[fs] uninstalled app data removal failed', err);
        }
    }

    /** Whether a site or worker is rooted at `root` or anywhere below it. */
    async #subtreeHostsContent(root: FSEntry): Promise<boolean> {
        const hosts = (entry: FSEntry) =>
            entry.subdomains.length > 0 || entry.workers.length > 0;
        if (hosts(root)) return true;
        try {
            await this.walkSubtree(
                root,
                async (page) => {
                    if (page.some(hosts)) throw new RemovalStopped();
                    return page.filter((entry) => entry.isDir);
                },
                async () => {},
            );
        } catch (err) {
            if (err instanceof RemovalStopped) return true;
            throw err;
        }
        return false;
    }

    /**
     * Walk `root`'s subtree a page of children at a time, depth first over
     * batches of sibling directories, so memory stays within depth × page.
     * `visit` gets each page after the page holding its parents and returns the
     * directories to descend into; `leave` gets each such batch once everything
     * under it has been visited.
     */
    async walkSubtree(
        root: FSEntry,
        visit: (page: FSEntry[]) => Promise<FSEntry[]>,
        leave: (dirs: FSEntry[]) => Promise<void>,
        fromPrimary = false,
    ): Promise<void> {
        const limit = FSService.SUBTREE_PAGE_SIZE;
        const batchSize = FSService.SUBTREE_WALK_PARENTS;
        const stack: Array<{
            dirs: FSEntry[];
            after?: FSEntry;
            done: boolean;
        }> = [{ dirs: [root], done: false }];
        const openDirs = new Set([root.uuid]);
        while (stack.length > 0) {
            const frame = stack[stack.length - 1]!;
            if (frame.done) {
                stack.pop();
                for (const dir of frame.dirs) openDirs.delete(dir.uuid);
                // The root itself is the caller's.
                if (stack.length > 0) await leave(frame.dirs);
                continue;
            }
            const listed = await this.stores.fsEntry.listChildrenOfParents(
                frame.dirs,
                { limit, after: frame.after, primary: fromPrimary },
            );
            frame.done = listed.length < limit;
            frame.after = listed[listed.length - 1];
            const page = listed.filter((entry) => !openDirs.has(entry.uuid));
            if (page.length === 0) continue;
            const dirs = await visit(page);
            let batches: FSEntry[][] = [];
            for (let i = 0; i < dirs.length; i += batchSize) {
                batches.push(dirs.slice(i, i + batchSize));
            }
            if (batches.length > 1) {
                // Probe sibling batches together, so the ones holding nothing
                // finish without a round trip each.
                const probes = await Promise.all(
                    batches.map((batch) =>
                        this.stores.fsEntry.listChildrenOfParents(batch, {
                            limit: 1,
                            primary: fromPrimary,
                        }),
                    ),
                );
                const empty = batches.filter((_, i) => !probes[i]?.length);
                if (empty.length > 0) await leave(empty.flat());
                batches = batches.filter((_, i) => probes[i]?.length);
            }
            for (const batch of batches) {
                for (const dir of batch) openDirs.add(dir.uuid);
                stack.push({ dirs: batch, done: false });
            }
        }
    }

    /**
     * Hard-delete every FS entry owned by `userId`: first every file it owns,
     * objects before rows, then its directories, leaves before the directories
     * holding them, so no row delete cascades. Used by account deletion; emits
     * no `fs.remove.node`.
     *
     * An entry whose object could not be deleted is kept, with the directories
     * above it, and the call throws once everything else is gone. Safe to run
     * again.
     */
    async removeAllForUser(
        userId: number,
        signal?: AbortSignal,
    ): Promise<void> {
        const limit = FSService.SUBTREE_PAGE_SIZE;
        const { fsEntry } = this.stores;
        let kept = 0;
        let removed = 0;
        const removeTree = async (directory: FSEntry) => {
            try {
                const gone = await this.#removeDescendants(directory, {
                    proceed: async () => !signal?.aborted,
                    fromPrimary: true,
                    includeRoot: true,
                });
                if (!gone) signal?.throwIfAborted();
                removed += 1;
            } catch (err) {
                if (!(err instanceof HttpError)) throw err;
                kept += 1;
            }
        };
        // Rows at or below `afterId` were visited; any still there were kept.
        const drain = async (only: { roots?: boolean; files?: boolean }) => {
            let afterId = 0;
            for (;;) {
                signal?.throwIfAborted();
                const page = await fsEntry.listOwnedFromPrimary(userId, {
                    afterId,
                    limit,
                    ...only,
                });
                if (page.length === 0) return;
                afterId = page[page.length - 1]!.id;
                const files = page.filter((entry) => !entry.isDir);
                const undeleted = await this.#removeDescendantsStorage(files);
                for (const uuid of await this.#discardThumbnails(
                    files.filter((entry) => !undeleted.has(entry.uuid)),
                )) {
                    undeleted.add(uuid);
                }
                kept += undeleted.size;
                removed += files.length - undeleted.size;
                await fsEntry.deleteEntries(
                    files.filter((entry) => !undeleted.has(entry.uuid)),
                );
                // Deepest first, so a directory goes before one that holds it.
                const directories = page
                    .filter((entry) => entry.isDir)
                    .sort((a, b) => b.path.length - a.path.length);
                for (const directory of directories) {
                    await removeTree(directory);
                }
            }
        };
        for (;;) {
            kept = 0;
            removed = 0;
            // By owner, however a file is linked to its directory: a walk
            // down the tree misses one linked only by `parent_id`.
            await drain({ files: true });
            // The home and purge roots hold nearly everything else; what is
            // left sits in other users' directories.
            await drain({ roots: true });
            await drain({});
            // A directory kept for one this pass then removed goes next pass.
            if (kept === 0 || removed === 0) break;
        }
        if (kept > 0) throw storageRemovalFailed(kept);
    }

    /**
     * Delete the thumbnails, and whatever else was derived from them, of
     * entries removed without `fs.remove.node`, which is what deletes them
     * otherwise. Returns the uuids that may still have something stored.
     */
    async #discardThumbnails(entries: FSEntry[]): Promise<Set<string>> {
        const failed = new Set<string>();
        const files = entries.filter((entry) => !entry.isDir);
        if (
            files.length > 0 &&
            this.clients.event.hasListeners('fs.purge.files')
        ) {
            const meta: EventMetadata = {};
            await this.clients.event.emitAndWaitConcurrently(
                'fs.purge.files',
                { entries: files },
                meta,
            );
            if (meta.listener_failed) {
                for (const { uuid } of files) failed.add(uuid);
            }
        }
        const withThumbnails = entries.filter(
            (entry) => !entry.isDir && entry.thumbnail,
        );
        if (
            withThumbnails.length === 0 ||
            !this.clients.event.hasListeners('thumbnail.discarded')
        ) {
            return failed;
        }
        await runWithConcurrencyLimit(
            withThumbnails,
            THUMBNAIL_DISCARD_CONCURRENCY,
            async (entry) => {
                const meta: EventMetadata = {};
                await this.clients.event.emitAndWaitConcurrently(
                    'thumbnail.discarded',
                    { uuid: entry.uuid, url: entry.thumbnail! },
                    meta,
                );
                if (meta.listener_failed) failed.add(entry.uuid);
            },
        );
        return failed;
    }

    /**
     * Delete the objects behind `descendants`. Returns the uuids of the ones
     * whose object is still stored.
     */
    async #removeDescendantsStorage(
        descendants: FSEntry[],
    ): Promise<Set<string>> {
        // Group file descendants by bucket+region for batch delete.
        const grouped = new Map<
            string,
            { bucket: string; region: string; keys: string[] }
        >();
        for (const child of descendants) {
            if (child.isDir || child.isShortcut || child.isSymlink) continue;
            if (!child.bucket || !child.bucketRegion) continue;
            const groupKey = `${child.bucketRegion}::${child.bucket}`;
            const group = grouped.get(groupKey) ?? {
                bucket: child.bucket,
                region: child.bucketRegion,
                keys: [],
            };
            group.keys.push(child.uuid);
            grouped.set(groupKey, group);
        }
        const undeleted = await Promise.all(
            Array.from(grouped.values()).map((group) =>
                this.stores.s3Object.deleteObjects(
                    { bucket: group.bucket, objectKeys: group.keys },
                    group.region,
                ),
            ),
        );
        return new Set(undeleted.flat());
    }

    /**
     * Removed entries publish with `survivors` as their ancestors: the
     * directories that still exist above them once the delete is done.
     */
    #emitRemoveEvents(
        entries: FSEntry[],
        survivors: () => Promise<AncestorChain>,
    ): void {
        for (const entry of entries) {
            // Ship the entry under every alias existing handlers use — `node`,
            // `entry`, `target`. The thumbnails extension destructures
            // `{ target }`, and the bare `{ node, entry }` shape landed
            // `target: undefined` → crash on `target.thumbnail`.
            try {
                this.clients.event.emit(
                    'fs.remove.node',
                    { node: entry, entry, target: entry },
                    {},
                );
            } catch {
                // Non-critical.
            }
        }
        this.#dispatchEvents('fs.remove.node', entries, {
            ancestors: survivors,
        });
    }

    /** A chain read on first use and shared by every caller after. */
    #memoizedChain(path: string): () => Promise<AncestorChain> {
        let chain: Promise<AncestorChain> | null = null;
        return () => (chain ??= this.stores.fsEntry.getAncestorChain(path));
    }

    /**
     * Publish committed changes to whoever subscribed to them.
     *
     * Post-commit and fire-and-forget: the write already happened, so nothing
     * here may fail it or slow it down. A batch runs at bounded concurrency in
     * one background task. The ancestor walk is a thunk because almost every
     * write belongs to a user with no subscriptions, and that user must not pay
     * for the walk to find out.
     *
     * `movedFrom` is a move only: the folder `entry` left needs its own
     * ancestor walk, taken from where it used to live, or its subscribers would
     * never hear the node went.
     *
     * `ancestors` lets a caller that already knows the chain supply it instead
     * of walking from each entry's path.
     */
    #dispatchEvents(
        key: EventKey,
        entries: FSEntry | FSEntry[],
        options: {
            movedFrom?: { path: string };
            ancestors?: (entry: FSEntry) => Promise<AncestorChain>;
        } = {},
    ): void {
        const events = this.services.events;
        if (!events?.enabled) return;
        const batch = Array.isArray(entries) ? entries : [entries];
        if (batch.length === 0) return;
        const { movedFrom } = options;
        const fsEntry = this.stores.fsEntry;
        const ancestors =
            options.ancestors ??
            ((entry: FSEntry) => fsEntry.getAncestorChain(entry.path));
        const actor = Context.get('actor') as Actor | undefined;
        // Puter filing into the account still carries the chain depth of
        // whatever caused it.
        const writerId = actingUserId();
        const handlerDepth = handlerDepthOf(actor);
        const viaWorker = viaWorkerOf(actor);
        const movedFromChain = movedFrom && {
            path: movedFrom.path,
            ancestors: () => fsEntry.getAncestorChain(movedFrom.path),
        };
        void (async () => {
            try {
                const results = await runWithConcurrencyLimitSettled(
                    batch,
                    EVENT_DISPATCH_CONCURRENCY,
                    (entry) =>
                        events.dispatchFs(key, entry, {
                            actingUserId: writerId,
                            handlerDepth,
                            viaWorker,
                            ancestors: () => ancestors(entry),
                            ...(movedFromChain
                                ? { movedFrom: movedFromChain }
                                : {}),
                        }),
                );
                for (const result of results) {
                    if (result.status === 'rejected')
                        console.warn(
                            '[fs] event dispatch failed',
                            result.reason,
                        );
                }
            } catch (err) {
                console.warn('[fs] event dispatch failed', err);
            }
        })();
    }

    /**
     * Publish entries a copy created as a plain `add` — the same thing a write
     * or an upload publishes. Events-API dispatch only: `fs.create.*` on the
     * internal bus has consumers a copy has never reached, and the copy's own
     * bus event stays `fs.copy.node`.
     *
     * Links are left out: a shortcut names another node, so what a subscriber
     * should be told about one is unsettled.
     *
     * `above` gives the new entries between one and the destination parent,
     * innermost first, so a tree copy costs one ancestor walk rather than one
     * per entry.
     */
    #publishCopiedEntries(
        entries: FSEntry[],
        above: (entry: FSEntry) => AncestorChain,
        destinationChain: () => Promise<AncestorChain>,
    ): void {
        const ancestors = async (entry: FSEntry) => [
            { uid: entry.uid, path: entry.path },
            ...above(entry),
            ...(await destinationChain()),
        ];
        const nodes = entries.filter((e) => !e.isSymlink && !e.isShortcut);
        const dirs = nodes.filter((e) => e.isDir);
        const files = nodes.filter((e) => !e.isDir);
        this.#dispatchEvents('fs.create.directory', dirs, { ancestors });
        this.#dispatchEvents('fs.create.file', files, { ancestors });
    }

    /**
     * Announce sessions ending without a completion, so the thumbnail an upload
     * session may have been handed an upload URL for is deleted.
     */
    #discardSessionThumbnails(sessions: PendingUploadSession[]): void {
        if (sessions.length === 0) return;
        try {
            this.clients.event.emit(
                'thumbnail.upload.discarded',
                {
                    items: sessions.map((session) => ({
                        uuid: session.overwriteTargetUid ?? session.objectKey,
                        sessionKey: session.objectKey,
                    })),
                },
                {},
            );
        } catch (error) {
            console.warn('[fs] failed to announce discarded uploads', error);
        }
    }

    /**
     * Marks the sessions failed and discards the thumbnails of those it marked.
     * Returns their ids; completed sessions are left alone.
     */
    async #failSessions(
        sessions: PendingUploadSession[],
        reason: string,
    ): Promise<Set<string>> {
        const marked = await this.stores.fsEntry.markPendingEntriesFailed(
            sessions.map((session) => session.sessionId),
            reason,
        );
        this.#discardSessionThumbnails(
            sessions.filter((session) => marked.has(session.sessionId)),
        );
        return marked;
    }

    /**
     * Emit one of the lifecycle events that `extension.on('fs.…')` consumers
     * expect (cf-file-cache, future thumbnails-style extensions). Payload
     * carries multiple aliases (`node` / `entry` / `uid`) so handlers using any
     * existing calling convention just work.
     *
     * Currently emitted: fs.create.{file,directory,shortcut,symlink}
     * fs.write.file — overwrite of an existing file fs.rename — in-place name
     * change (move emits fs.move.node separately); both carry the path the node
     * left via `movedFrom`.
     *
     * Skipped intentionally: `fs.pending.*` (no real entry yet at signed-URL
     * issue time) and per-flavor `fs.move.file` (move already emits
     * `fs.move.node`).
     */
    #emitFsEvent<T extends EventKey>(
        name: T,
        entry: FSEntry,
        extras: Record<string, unknown> = {},
        movedFrom?: { path: string },
    ): void {
        try {
            this.clients.event.emit(
                name,
                // The aliases are what existing handlers destructure; the cast
                // is what lets one helper serve every key that carries them.
                {
                    node: entry,
                    entry,
                    uid: entry.uuid,
                    ...extras,
                } as EventMap[T],
                {},
            );
        } catch {
            console.warn('missing event emissions');
        }
        this.#dispatchEvents(name, entry, { movedFrom });
        if (movedFrom) this.services.fileSearch?.noteMoved(entry);
        else this.services.fileSearch?.noteChanged(entry.userId, [entry]);
    }

    async #undoMoveThatBreaksTree(
        source: FSEntry,
        destinationParent: FSEntry,
        metadataPatched: boolean,
    ): Promise<void> {
        // A home folder never moves, so its chain is just itself.
        if (
            destinationParent.parentUid === null &&
            destinationParent.parentId === null
        ) {
            return;
        }
        const chain = await this.stores.fsEntry.getAncestorUuidsFromPrimary(
            destinationParent.uuid,
        );
        const loops = chain.uuids.includes(source.uuid);
        if (chain.complete && !loops) return;
        const restore = (name: string, path: string) =>
            this.stores.fsEntry.updateEntry(source.uuid, {
                name,
                path,
                userId: source.userId,
                parentId: source.parentId,
                parentUid: source.parentUid,
                modified: source.modified,
                ...(metadataPatched ? { metadata: source.metadata } : {}),
            });
        try {
            await restore(source.name, source.path);
        } catch (err) {
            if (!isUniqueViolation(err)) throw err;
            // Its old name was taken meanwhile; the subtree follows the new one.
            const parentPath = pathPosix.dirname(source.path);
            const name = await this.#findDedupedName(
                { path: parentPath },
                source.name,
            );
            const path = pathPosix.join(parentPath, name);
            await restore(name, path);
            await this.stores.fsEntry.updatePathPrefixForUser(
                source.userId,
                source.path,
                path,
                undefined,
                source.uuid,
            );
        }
        throw loops ? moveIntoItselfError() : unreachableDestinationError();
    }

    /**
     * Move an entry to a new parent (and optionally rename in the same op).
     * Works for files and directories. Updates descendant paths when moving a
     * directory.
     */
    async move(
        userId: number,
        input: {
            source: FSEntry;
            destinationParent: FSEntry;
            newName?: string;
            overwrite?: boolean;
            dedupeName?: boolean;
            /**
             * Optional metadata to overwrite on the moved entry. Callers use
             * this for trash/restore: when moving into Trash the GUI stores `{
             * original_name, original_path, trashed_ts }` here so the restore
             * path and trash listing can recover the pre-trash name.
             */
            newMetadata?: Record<string, unknown> | null;
        },
    ): Promise<FSEntry> {
        const { source, destinationParent } = input;
        this.#assertNotUserRoot(source, 'move');
        // The source only: moving *into* another app's AppData is a write, and
        // ACL plus the fs:write class already cover that.
        await this.#assertCrossAppDeleteAllowed(source, 'move');
        await this.#assertCanRestructure(source, userId);
        await this.#assertAppCanMoveOut(source, destinationParent, userId);
        // Write inside a shared folder reorganizes it, it does not empty it.
        if (
            source.userId !== userId &&
            source.userId !== destinationParent.userId
        ) {
            throw new HttpError(
                403,
                "Cannot move an entry out of its owner's tree",
                { legacyCode: 'forbidden' },
            );
        }
        if (!destinationParent.isDir) {
            throw new HttpError(400, 'Destination parent is not a directory', {
                legacyCode: 'dest_is_not_a_directory',
            });
        }
        if (
            source.isDir &&
            (destinationParent.uuid === source.uuid ||
                destinationParent.path.startsWith(`${source.path}/`))
        ) {
            throw moveIntoItselfError();
        }

        // Authorized without write there, so a collision must not answer.
        const actor = Context.get('actor') as Actor | undefined;
        const intoSomeoneElsesTrash =
            isOwnersTrash(source, destinationParent) &&
            destinationParent.userId !== userId;
        const intoRestrictedTrash =
            isOwnersTrash(source, destinationParent) &&
            (intoSomeoneElsesTrash ||
                (actor !== undefined && !isAccountContext(actor)));

        let name = input.newName ?? source.name;
        this.#assertUsableName(name);
        // Always, not only on a collision, or the name answers it instead.
        if (intoSomeoneElsesTrash) {
            const ext = pathPosix.extname(name);
            const stem = ext ? name.slice(0, -ext.length) : name;
            name = `${stem} (${source.uuid.slice(0, 8)})${ext}`;
        }
        const pathIn = (entryName: string) =>
            destinationParent.path === '/'
                ? `/${entryName}`
                : `${destinationParent.path}/${entryName}`;
        const targetPath = pathIn(name);
        // Ahead of the overwrite below. A deduped name keeps the parent, so it
        // is covered too.
        this.#assertAppDataStays(source.path, targetPath);
        const newMetadata = this.#reconcileTrashMetadata(
            source,
            destinationParent,
            input.newMetadata,
        );

        const collision = await this.#overwriteOccupant(
            targetPath,
            await this.stores.fsEntry.getEntryByPath(targetPath, {
                foldedNames: true,
            }),
            input.overwrite,
        );
        let replaced: FSEntry | null = null;
        if (collision && collision.uuid !== source.uuid) {
            const plan = await this.#planMoveCollision(
                source,
                collision,
                destinationParent,
                name,
                input,
                { intoRestrictedTrash },
            );
            name = plan.name;
            if (plan.replace) replaced = collision;
        }

        // Moving your entry into another tree hands it over, bytes included,
        // so they have to fit the new owner's allowance. Checked before an
        // overwrite removes anything, crediting what that removal frees.
        const newOwnerId = destinationParent.userId;
        if (newOwnerId !== source.userId) {
            const [incomingSize, freedSize] = await Promise.all([
                this.#entryStorageSizeWithVersions(source, newOwnerId),
                replaced?.userId === newOwnerId
                    ? this.#entryStorageSizeWithVersions(replaced, newOwnerId)
                    : 0,
            ]);
            await this.#assertStorageAllowance(
                newOwnerId,
                incomingSize,
                freedSize,
            );
        }
        if (replaced) {
            await this.remove(userId, { entry: replaced, recursive: true });
        }

        let metadataPatch: string | null | undefined;
        if (newMetadata === null) metadataPatch = null;
        else if (newMetadata && typeof newMetadata === 'object')
            metadataPatch = JSON.stringify(
                this.#stripReservedMetadataKeys(newMetadata),
            );

        const applyMove = (entryName: string) =>
            this.stores.fsEntry.updateEntry(source.uuid, {
                name: entryName,
                path: pathIn(entryName),
                userId: newOwnerId,
                parentId: destinationParent.id,
                parentUid: destinationParent.uuid,
                ...(metadataPatch !== undefined
                    ? { metadata: metadataPatch }
                    : {}),
            });

        let updated: FSEntry;
        try {
            updated = await applyMove(name);
        } catch (err) {
            // The name was taken after the probe above: a concurrent move, or
            // an occupant the replica hadn't seen yet, or one it still shows
            // after the primary replaced it. Resolve it as if the probe had
            // found it, then try once more.
            if (!isUniqueViolation(err)) throw err;
            const raced = await this.stores.fsEntry.getEntryByPath(
                pathIn(name),
                { primary: true, foldedNames: true },
            );
            if (raced && raced.uuid !== source.uuid) {
                const plan = await this.#planMoveCollision(
                    source,
                    raced,
                    destinationParent,
                    name,
                    input,
                    { intoRestrictedTrash },
                );
                if (plan.replace) {
                    await this.remove(userId, {
                        entry: raced,
                        recursive: true,
                    });
                }
                name = plan.name;
            }
            updated = await applyMove(name);
        }
        if (source.isDir) {
            await this.#undoMoveThatBreaksTree(
                source,
                destinationParent,
                metadataPatch !== undefined,
            );
        }
        const finalPath = pathIn(name);

        if (source.isDir && source.path !== finalPath) {
            await this.stores.fsEntry.updatePathPrefixForUser(
                source.userId,
                source.path,
                finalPath,
                newOwnerId,
                source.uuid,
            );
        }

        // The subtree changed hands, so the owner recorded on its shares did
        // too. Stale there drops them from the new owner's outbound listing.
        if (newOwnerId !== source.userId) {
            await Promise.all([
                this.stores.share.reassignEntryOwnerUnder(
                    newOwnerId,
                    finalPath,
                ),
                // Whoever has versions by now, earlier owners may have had them.
                fileLibrarySwitches(this.config).versions &&
                    this.#reassignVersions(
                        source.userId,
                        newOwnerId,
                        finalPath,
                    ),
            ]);
        }

        try {
            this.clients.event.emit(
                'fs.move.node',
                {
                    node: updated,
                    fromPath: source.path,
                    toPath: finalPath,
                    fromUserId: source.userId,
                },
                {},
            );
        } catch {
            // ignore — non-critical.
        }
        this.#dispatchEvents('fs.move.node', updated, {
            movedFrom: { path: source.path },
        });
        this.services.fileSearch?.noteMoved(updated, source.userId);

        // Deleting is a move into Trash, and a grant follows its entry there,
        // so recipients keep their access unless it is withdrawn here. Awaited,
        // and after the events, so the holders still hear the item go.
        if (isOwnersTrash(source, destinationParent)) {
            await this.services.share.onEntryTrashed(updated);
        }
        return updated;
    }

    /**
     * Counts the earlier versions under a moved entry towards its new owner.
     * The move is done, so on a failure this is left to a task.
     */
    async #reassignVersions(
        formerOwnerId: number,
        newOwnerId: number,
        path: string,
    ): Promise<void> {
        try {
            const any = await this.stores.fsEntry.reassignEarlierBytes(
                newOwnerId,
                path,
            );
            // They can be more than the new owner keeps.
            if (any && fileLibraryFor(this.config, newOwnerId).versions) {
                await this.services.versionHistory.trimLater(
                    newOwnerId,
                    TRIM_AFTER_MOVE_MS,
                );
            }
        } catch (err) {
            console.warn('[fs] versions of a move left to a task', err);
            try {
                await this.services.backgroundTasks.invoke(
                    REASSIGN_VERSIONS_TASK,
                    // Its own, so a later move is not taken for this one.
                    `${formerOwnerId}.${uuidv4()}`,
                    { ownerId: formerOwnerId, newOwnerId },
                );
            } catch (error) {
                console.error('[fs] versions of a move not reassigned', error);
            }
        }
    }

    /**
     * The entry an overwrite would remove at `path`, as the primary has it.
     * Removal takes an entry by uuid, and a replica can still show one here
     * that has since been renamed away or replaced.
     */
    async #overwriteOccupant(
        path: string,
        seen: FSEntry | null,
        overwrite: boolean | undefined,
    ): Promise<FSEntry | null> {
        if (!seen || !overwrite) return seen;
        return this.stores.fsEntry.getEntryByPath(path, {
            primary: true,
            foldedNames: true,
        });
    }

    /**
     * Decide a move whose name is held by `occupant`: replace it, pick a
     * deduped name, or refuse. Writes nothing; with `replace`, the caller
     * removes `occupant` before moving to `name`.
     */
    async #planMoveCollision(
        source: FSEntry,
        occupant: FSEntry,
        destinationParent: FSEntry,
        name: string,
        input: { overwrite?: boolean; dedupeName?: boolean },
        opts: { intoRestrictedTrash?: boolean } = {},
    ): Promise<{ name: string; replace: boolean }> {
        // Ahead of `overwrite`, so a collision there destroys nothing.
        if (opts.intoRestrictedTrash) {
            return {
                name: await this.#findDedupedName(destinationParent, name),
                replace: false,
            };
        }
        const folded = holdsFoldedName(
            occupant,
            childPath(destinationParent.path, name),
        );
        if (input.overwrite && !folded) {
            this.#assertNotReplacingAncestor(source, occupant);
            return { name, replace: true };
        }
        if (input.dedupeName) {
            return {
                name: await this.#findDedupedName(destinationParent, name),
                replace: false,
            };
        }
        if (folded && input.overwrite) throw foldedNameConflict(name);
        // v1 wire contract: clients (the GUI's move/paste flows among them)
        // key on `item_with_same_name_exists` + `entry_name` to offer a
        // replace/skip prompt.
        const shownName = folded ? occupant.name : name;
        throw new HttpError(
            409,
            `An entry named \`${shownName}\` already exists`,
            {
                legacyCode: 'item_with_same_name_exists',
                fields: { entry_name: shownName },
            },
        );
    }

    /**
     * Refuse to overwrite a directory the source sits inside: removing it would
     * take the source down with it.
     */
    #assertNotReplacingAncestor(source: FSEntry, occupant: FSEntry): void {
        if (occupant.isDir && source.path.startsWith(`${occupant.path}/`)) {
            throw new HttpError(
                400,
                `Cannot replace \`${occupant.name}\`: it contains the item being moved or copied`,
                { legacyCode: 'bad_request' },
            );
        }
    }

    /**
     * Copy an entry to a new parent. For directories, walks descendants and
     * issues S3 CopyObject + DB inserts. Thumbnail URLs on entries ride along
     * in the DB column — the thumbnail extension is notified via `fs.copy.node`
     * so it can duplicate the backing S3 object (otherwise deleting one copy
     * would nuke the other's thumbnail). Each entry the copy creates publishes
     * as `add`; a copied shortcut or symlink does not.
     */
    async copy(
        userId: number,
        input: {
            source: FSEntry;
            destinationParent: FSEntry;
            newName?: string;
            overwrite?: boolean;
            dedupeName?: boolean;
            storageAllowanceMax?: number;
        },
    ): Promise<FSEntry> {
        const { source, destinationParent } = input;
        if (!destinationParent.isDir) {
            throw new HttpError(400, 'Destination parent is not a directory', {
                legacyCode: 'dest_is_not_a_directory',
            });
        }
        if (
            source.isDir &&
            (destinationParent.path === source.path ||
                destinationParent.path.startsWith(`${source.path}/`))
        ) {
            throw new HttpError(
                400,
                'Cannot copy a directory into itself or a descendant',
                { legacyCode: 'cannot_copy_directory_into_itself' },
            );
        }
        await this.#assertCarriesNoClosedAppData(source, 'copy');

        const name = input.newName ?? source.name;
        this.#assertUsableName(name);
        const targetPath = childPath(destinationParent.path, name);
        // The copy brings its own contents, so it can hold any app's root.
        if (isAppDataFolderPath(targetPath))
            this.#assertAppDataStays(targetPath);
        await this.#assertCreatesNoForeignAppData(targetPath);
        const held: HeldUploadReservation[] = [];
        const copy = () => this.#copyOnto(userId, input, name, held);
        try {
            if (!source.isDir || !input.overwrite) return await copy();
            // Two overwriting directory copies onto one path would each
            // remove what the other is still writing. Redis is per region, so
            // a pair split across regions is caught by the catch below.
            return await withRedisLock(
                this.clients.redis,
                `fs:copy:${destinationParent.uuid}:${foldCase(name)}`,
                copy,
                {
                    ttlMs: COPY_LOCK_TTL_MS,
                    attempts: COPY_LOCK_ATTEMPTS,
                    retryMs: COPY_LOCK_RETRY_MS,
                    onUnavailable: 'run',
                    onBusy: () => {
                        throw new HttpError(
                            409,
                            'Another copy to this destination is in progress',
                            { legacyCode: 'conflict' },
                        );
                    },
                },
            );
        } catch (err) {
            // A row the copy refers to, such as the directory it was writing
            // into, was deleted under it.
            if (isMissingParentViolation(err)) {
                throw new HttpError(
                    409,
                    'An item this copy depends on was removed while it ran',
                    { legacyCode: 'conflict', cause: err },
                );
            }
            throw err;
        } finally {
            await this.#settleUploadReservations(held);
        }
    }

    /**
     * {@link copy} once its input is checked and the destination is held. Adds
     * the storage it reserves to `held`.
     */
    async #copyOnto(
        userId: number,
        input: Parameters<FSService['copy']>[1],
        requestedName: string,
        held: HeldUploadReservation[],
    ): Promise<FSEntry> {
        const { source, destinationParent } = input;
        let name = requestedName;
        const targetPath = childPath(destinationParent.path, name);

        const collision = await this.#overwriteOccupant(
            targetPath,
            await this.stores.fsEntry.getEntryByPath(targetPath, {
                foldedNames: true,
            }),
            input.overwrite,
        );
        // Overwriting the source would delete it before it is read.
        const replacesSource = collision?.uuid === source.uuid;
        const replacesCollision =
            !!collision &&
            !!input.overwrite &&
            !replacesSource &&
            !holdsFoldedName(collision, targetPath);

        const sourceTotals = source.isDir
            ? await this.stores.fsEntry.getSubtreeTotals(
                  source.userId,
                  source.path,
              )
            : { size: source.size ?? 0, entries: 1 };
        if (sourceTotals.entries > MAX_COPY_ENTRIES) {
            throw new HttpError(
                400,
                `A folder with more than ${MAX_COPY_ENTRIES} items can't be copied at once`,
                { legacyCode: 'bad_request' },
            );
        }

        // A copy duplicates the bytes for real, so it costs the same against
        // the allowance as writing them. Reserve before the overwrite below
        // removes anything, and credit what that removal frees.
        const allowance: CopyAllowance = {
            ownerId: destinationParent.userId,
            max: this.#allowanceOverrideFor(
                destinationParent.userId,
                userId,
                input.storageAllowanceMax,
            ),
            reserved: 0,
        };
        const reserved = await this.#reserveUploadStorage(
            userId,
            [
                {
                    sessionId: uuidv4(),
                    path: targetPath,
                    ownerId: allowance.ownerId,
                    incomingSize: sourceTotals.size,
                    existingSize:
                        collision && replacesCollision
                            ? await this.#entryStorageSizeWithVersions(
                                  collision,
                                  allowance.ownerId,
                              )
                            : 0,
                    expiresInSeconds: STORE_RESERVATION_SECONDS,
                },
            ],
            input.storageAllowanceMax,
        );
        held.push(...reserved.held);
        allowance.reserved = reserved.held[0]?.bytes ?? 0;

        if (collision) {
            if (replacesCollision) {
                this.#assertNotReplacingAncestor(source, collision);
                await this.remove(userId, {
                    entry: collision,
                    recursive: true,
                });
            } else if (input.dedupeName) {
                name = await this.#findDedupedName(destinationParent, name);
            } else if (input.overwrite && !replacesSource) {
                throw foldedNameConflict(name);
            } else if (input.overwrite) {
                throw new HttpError(400, 'Cannot copy an item over itself', {
                    legacyCode: 'bad_request',
                });
            } else {
                // v1 wire contract, as in move() above.
                const shownName = holdsFoldedName(collision, targetPath)
                    ? collision.name
                    : name;
                throw new HttpError(
                    409,
                    `An entry named \`${shownName}\` already exists`,
                    {
                        legacyCode: 'item_with_same_name_exists',
                        fields: { entry_name: shownName },
                    },
                );
            }
        }

        // One ancestor walk for the whole copy, run only if something needs
        // it — the destination parent's own chain is the same for every
        // entry the copy creates.
        const destinationChain = this.#memoizedChain(destinationParent.path);
        // The new entries above a given new directory, innermost first, so a
        // descendant's chain can be built without reading anything back.
        const aboveByNewPath = new Map<string, AncestorChain>();
        const publish = (copied: FSEntry[]) =>
            this.#publishCopiedEntries(
                copied,
                (entry) =>
                    aboveByNewPath.get(pathPosix.dirname(entry.path)) ?? [],
                destinationChain,
            );

        const [newRoot] = await this.#copyEntries(
            userId,
            [{ source, parent: destinationParent, name }],
            publish,
            allowance,
        );
        if (!newRoot) {
            throw new HttpError(500, 'Failed to copy entry', {
                legacyCode: 'internal_error',
            });
        }
        if (!source.isDir) {
            this.#announce('fs.copy.root', { source, copy: newRoot });
            return newRoot;
        }
        aboveByNewPath.set(newRoot.path, [
            { uid: newRoot.uid, path: newRoot.path },
        ]);

        // A page holds children of directories already copied, so it is one
        // batch of inserts and S3 copies. Copies are keyed by source uuid and
        // dropped once nothing under them is left to copy.
        const copyOf = new Map<string, FSEntry>([[source.uuid, newRoot]]);
        await this.walkSubtree(
            source,
            async (page) => {
                const items = page.flatMap((descendant): CopyItem[] => {
                    const parent = copyOf.get(descendant.parentUid ?? '');
                    return parent
                        ? [
                              {
                                  source: descendant,
                                  parent,
                                  name: descendant.name,
                              },
                          ]
                        : [];
                });
                const copied = await this.#copyEntries(
                    userId,
                    items,
                    publish,
                    allowance,
                );
                const dirs: FSEntry[] = [];
                items.forEach((item, index) => {
                    const entry = copied[index];
                    if (!entry?.isDir) return;
                    copyOf.set(item.source.uuid, entry);
                    aboveByNewPath.set(entry.path, [
                        { uid: entry.uid, path: entry.path },
                        ...(aboveByNewPath.get(item.parent.path) ?? []),
                    ]);
                    dirs.push(item.source);
                });
                return dirs;
            },
            async (dirs) => {
                for (const dir of dirs) {
                    const copy = copyOf.get(dir.uuid);
                    copyOf.delete(dir.uuid);
                    if (copy) aboveByNewPath.delete(copy.path);
                }
            },
        );
        this.#announce('fs.copy.root', { source, copy: newRoot });

        return newRoot;
    }

    /**
     * Copy `items` into parents that already exist, keeping their order, and
     * `publish` what was made. Directories, links and empty files are a row
     * each; files are S3 copies at bounded concurrency followed by one batched
     * insert.
     *
     * A failed S3 copy fails the call, but only after the objects that did copy
     * have their rows, so nothing is left in the bucket unreferenced.
     */
    async #copyEntries(
        userId: number,
        items: CopyItem[],
        publish: (copied: FSEntry[]) => void,
        allowance: CopyAllowance,
    ): Promise<FSEntry[]> {
        const copied = new Array<FSEntry>(items.length);
        const settle = async () => {
            const pairs = items.flatMap(({ source }, index) => {
                const copy = copied[index];
                return copy ? [{ source, copy }] : [];
            });
            if (held) {
                await this.services.fileMetadata.completeCopies(
                    await held,
                    pairs,
                );
            }
            publish(pairs.map(({ copy }) => copy));
            this.services.fileSearch?.noteCopied(pairs);
        };
        // First, as a source may be deleted while its bytes are copied.
        const held = this.services.fileMetadata?.holdForCopies(
            items
                .filter((item) => this.#copiesFileMetadata(item))
                .map(({ source }) => source),
        );
        const files: Array<{ item: CopyItem; index: number; key: string }> = [];
        const rows = await runWithConcurrencyLimitSettled(
            items,
            COPY_CONCURRENCY,
            async (item, index) => {
                const input = this.#rowCopyInput(item);
                if (input) {
                    copied[index] =
                        await this.stores.fsEntry.createNonFileEntry(input);
                    return;
                }
                files.push({ item, index, key: uuidv4() });
            },
        );
        const rowFailure = rows.find((r) => r.status === 'rejected');
        if (rowFailure) {
            await settle();
            throw (rowFailure as PromiseRejectedResult).reason;
        }
        if (files.length === 0) {
            await settle();
            return copied;
        }

        const results = await runWithConcurrencyLimitSettled(
            files,
            COPY_CONCURRENCY,
            async ({ item, key }) => {
                const bucket = this.stores.s3Object.resolveBucket(
                    item.source.bucket,
                );
                const region = this.stores.s3Object.resolveRegion(
                    item.source.bucketRegion,
                );
                const versionId = await this.stores.s3Object.copyObject(
                    {
                        sourceBucket: bucket,
                        sourceKey: item.source.uuid,
                        destinationBucket: bucket,
                        destinationKey: key,
                    },
                    region,
                );
                const size = await this.#settleCopiedSize(
                    item.source,
                    bucket,
                    key,
                    region,
                    allowance,
                );
                return { size, versionId };
            },
        );
        const landed = files.filter(
            (_, i) => results[i]?.status === 'fulfilled',
        );
        const copies = new Map<string, { size: number; versionId?: string }>();
        files.forEach(({ key }, i) => {
            const result = results[i];
            if (result?.status === 'fulfilled') {
                copies.set(key, result.value);
            }
        });

        const created = await this.stores.fsEntry.batchCreateEntries(
            landed.map(
                ({ item: { source, parent, name }, key }) =>
                    ({
                        userId,
                        uuid: key,
                        path: childPath(parent.path, name),
                        size: copies.get(key)?.size ?? source.size ?? 0,
                        contentType: undefined,
                        metadata: this.#copiedMetadata(source.metadata),
                        thumbnail: source.thumbnail,
                        associatedAppId: source.associatedAppId,
                        immutable: source.immutable,
                        isPublic: source.isPublic,
                        bucket: source.bucket,
                        bucketRegion: source.bucketRegion,
                        copyOf: this.#metadataSource({ source, parent }),
                    }) as FSEntryCreateInput,
            ),
            false,
        );
        await this.services.fileVersion.noteWritten(
            created.map((entry) => ({
                entry,
                versionId: copies.get(entry.uuid)?.versionId,
                replaces: false,
            })),
        );
        const createdByUuid = new Map(
            created.map((entry) => [entry.uuid, entry]),
        );
        for (const { item, index, key } of landed) {
            const entry = createdByUuid.get(key);
            if (!entry) {
                throw new HttpError(500, 'Failed to copy file entry', {
                    legacyCode: 'internal_error',
                });
            }
            copied[index] = entry;
            try {
                this.clients.event.emit(
                    'fs.copy.node',
                    {
                        source: item.source,
                        copy: entry,
                        sourceObjectKey: item.source.uuid,
                        copyObjectKey: key,
                    },
                    {},
                );
            } catch {
                // ignore — non-critical.
            }
        }

        await settle();
        const failedAt = results.findIndex((r) => r?.status === 'rejected');
        if (failedAt === -1) return copied;
        const failed = files[failedAt] as (typeof files)[number];
        const reason = (results[failedAt] as PromiseRejectedResult).reason;
        // A ghost file — DB row present with a non-null bucket but its backing
        // S3 object gone. Mirror `readContent`: clean up the orphan and surface
        // a 404 instead of the copy's NoSuchKey.
        if (isMissingObjectError(reason)) {
            await this.#handleGhostFile(
                failed.item.source,
                failed.item.source.uuid,
            );
            throw new HttpError(404, 'File contents are missing', {
                legacyCode: 'subject_does_not_exist',
                cause: reason,
                // No path: a recipient addresses this entry by uuid.
                fields: { uid: failed.item.source.uuid },
            });
        }
        throw reason;
    }

    /**
     * The row a copy of a directory, link or empty file is, or null for a file
     * with an object to copy. Empty files have no backing object — `bucket` is
     * null — so a CopyObject for one would throw NoSuchKey.
     */
    /**
     * The size a just-copied object really has. The source row can predate an
     * overwrite whose bytes CopyObject picked up, so record what was copied and
     * charge any excess over what the copy reserved; a copy that no longer fits
     * is deleted and refused.
     */
    async #settleCopiedSize(
        source: FSEntry,
        bucket: string,
        key: string,
        region: string,
        allowance: CopyAllowance,
    ): Promise<number> {
        const recordedSize = source.size ?? 0;
        const probed = await this.#probeObject(bucket, key, region);
        const copiedSize =
            probed === 'missing' ? recordedSize : (probed.size ?? recordedSize);
        if (copiedSize <= recordedSize) return copiedSize;
        try {
            await this.#assertStorageAllowance(
                allowance.ownerId,
                copiedSize,
                Math.min(recordedSize, allowance.reserved),
                allowance.max,
            );
        } catch (error) {
            try {
                await this.stores.s3Object.deleteObject(bucket, key, region);
            } catch (deleteError) {
                console.warn(
                    `[fs] failed to delete rejected copy ${key}: ${this.#toErrorMessage(deleteError)}`,
                );
            }
            throw error;
        }
        return copiedSize;
    }

    #rowCopyInput({
        source,
        parent,
        name,
    }: CopyItem): Parameters<FSEntryStore['createNonFileEntry']>[0] | null {
        const metadata = this.#copiedMetadata(source.metadata);
        const associatedAppId = source.associatedAppId;
        const copyOf = this.#metadataSource({ source, parent });
        if (source.isDir) {
            return {
                parent,
                name,
                copyOf,
                kind: 'directory',
                metadata,
                thumbnail: source.thumbnail,
                associatedAppId,
                isPublic: source.isPublic,
            };
        }
        if (source.isSymlink) {
            return {
                parent,
                name,
                copyOf,
                kind: 'symlink',
                symlinkPath: source.symlinkPath,
                metadata,
                associatedAppId,
            };
        }
        if (source.isShortcut) {
            return {
                parent,
                name,
                copyOf,
                kind: 'shortcut',
                shortcutTo: source.shortcutTo,
                metadata,
                associatedAppId,
            };
        }
        if (hasNoBackingS3Object(source)) {
            return {
                parent,
                name,
                copyOf,
                kind: 'empty-file',
                metadata,
                thumbnail: source.thumbnail,
                associatedAppId,
                isPublic: source.isPublic,
                immutable: source.immutable,
            };
        }
        return null;
    }

    /** What a copy of `source` takes its file metadata from, if it does. */
    #metadataSource(
        item: Pick<CopyItem, 'source' | 'parent'>,
    ): number | undefined {
        return this.#copiesFileMetadata(item) ? item.source.id : undefined;
    }

    /** It is read as the source owner's and kept as the copy owner's. */
    #copiesFileMetadata({
        source,
        parent,
    }: Pick<CopyItem, 'source' | 'parent'>): boolean {
        return [source.userId, parent.userId].every(
            (ownerId) => fileLibraryFor(this.config, ownerId).metadata,
        );
    }

    /**
     * This method checks if the specified actor has permission to access the
     * entry provided. It will throw an error if the actor is not permitted
     */
    async checkFSAccess(
        entry: FSEntry,
        actor: Actor,
        mode: AclMode = 'write',
    ): Promise<void> {
        if (!entry) {
            throw new HttpError(400, 'Invalid FS Entry provided', {
                legacyCode: 'bad_request',
            });
        }

        await this.services.acl.assertFsAccess(actor, entry.path, mode, {
            forbiddenCode: 'access_denied',
        });
    }
}
