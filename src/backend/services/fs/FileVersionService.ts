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
import { actingUserId } from '../../core/actor.js';
import { HttpError } from '../../core/http/HttpError.js';
import { hasNoBackingS3Object, type FSEntry } from '../../stores/fs/FSEntry.js';
import {
    isArchivedObjectError,
    isInvalidRangeError,
    isKeptVersion,
    isMissingVersionError,
} from '../../stores/fs/S3ObjectStore.js';
import type { StoredVersion } from '../../stores/fs/FileVersionStore.js';
import type {
    GetObjectResult,
    ObjectVersion,
    StoredObjectVersion,
} from '../../stores/fs/s3Types.js';
import {
    runWithConcurrencyLimit,
    settleWithin,
} from '../../util/concurrency.js';
import { fileLibraryFor, fileLibrarySwitches } from '../../util/fileLibrary.js';
import {
    decodeCursor,
    normalizeLimit,
    sealCursor,
    unsealCursor,
    type PageResult,
} from '../../util/pagination.js';
import { PuterService } from '../types.js';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
/** How long a replica may lack a row the primary has. */
const REPLICA_LAG_MS = 60_000;
const MAX_VERSION_ID_LENGTH = 1024;

/** Files whose replaced version is looked up at a time. */
const LOOKUP_CONCURRENCY = 8;
/** A write's own version is among the newest, so one page nearly always does. */
const LOOKUP_PAGE_SIZE = 100;
/** Past the most that any plan keeps. */
const LOOKUP_PAGES = 11;
/**
 * How long a write waits for its versions to be recorded, which the next
 * storage check counts on. Enough for the largest batch at 100 ms a lookup, so
 * it only runs out when the object store is in trouble.
 */
export const RECORD_WAIT_MS = 8_000;
/** When a version that could not be recorded or deleted is tried once more. */
export const RECORD_RETRY_MS = 10_000;
/**
 * When an account's files are looked over after a clean-up failed. By then none
 * of what is recorded of them is taken for a write still going on.
 */
const RECONCILE_DELAY_MS = 5 * 60_000;
/** Versions of a file the clean-up reads before it deletes any. */
const TRIM_PAGES = 5;

/** A file just written, and what the bucket called the version it stored. */
export interface WrittenVersion {
    entry: FSEntry;
    versionId?: string;
    /** Whether it went over what the file held before. */
    replaces: boolean;
    /** Unless it is what `entry` says. */
    size?: number;
}

type KeptVersion = WrittenVersion & { versionId: string };

/** A file to bring down to its newest `keep` earlier versions. */
interface Trim {
    entry: FSEntry;
    keep: number;
    /** Its versions, newest first, if they are known. */
    listed?: FileListing;
}

interface FileListing {
    versions: ObjectVersion[];
    /** There are older ones than these. */
    more: boolean;
    /** Epoch ms. */
    listedAt: number;
}

export interface FileVersion {
    id: string;
    modified: number;
    size: number;
    isCurrent: boolean;
    /** Null when it isn't known who wrote it. */
    user: { username: string } | null;
    /** Kept, but not readable until it is retrieved from the archive. */
    archived: boolean;
}

/**
 * `page` starts the object store's page holding `after`, the last one read,
 * which was `modified` then (epoch ms).
 */
interface ListPosition {
    page?: string;
    after: string;
    modified: number;
    /** How many were listed with it. */
    listed: number;
}

/**
 * A file's history. The object store keeps the versions; here they are listed,
 * read and restored, and matched to who wrote them. Callers check for write
 * access first. Nothing here goes through the live file's read path, which
 * takes a missing object to mean the file is gone.
 */
export class FileVersionService extends PuterService {
    /** On for some account at least. */
    get enabled(): boolean {
        return fileLibrarySwitches(this.config).versions;
    }

    /**
     * Records versions just written, where the owner keeps any. With one that
     * replaced another, that other: it counts towards the owner's storage from
     * then on. What the owner doesn't keep is deleted after. Never throws, and
     * stops waiting after a while: the write is done.
     */
    async noteWritten(
        written: WrittenVersion[],
        userId = actingUserId(),
    ): Promise<void> {
        const kept = this.#withVersions(written);
        if (kept.length === 0) return;
        await settleWithin(this.#recordOrRetry(kept, userId), RECORD_WAIT_MS);
    }

    async #recordOrRetry(
        written: KeptVersion[],
        userId: number | undefined,
    ): Promise<void> {
        const left = await this.#record(written, userId);
        if (left.length === 0) return;
        setTimeout(
            () => void this.#recordAgain(left, userId),
            RECORD_RETRY_MS,
        ).unref();
    }

    /** By now a file can have moved to another account. */
    async #recordAgain(
        written: KeptVersion[],
        userId: number | undefined,
    ): Promise<void> {
        try {
            const found = await this.stores.fsEntry.getEntriesByIds(
                written.map(({ entry }) => entry.id),
            );
            const present = written.flatMap((write) => {
                const entry = found.get(write.entry.id);
                const size = write.size ?? write.entry.size ?? 0;
                return entry ? [{ ...write, entry, size }] : [];
            });
            await this.#record(this.#withVersions(present), userId);
        } catch (err) {
            console.warn('[fs] versions not recorded', err);
        }
    }

    #withVersions(written: WrittenVersion[]): KeptVersion[] {
        return written.flatMap(({ versionId, ...write }) =>
            isKeptVersion(versionId) &&
            fileLibraryFor(this.config, write.entry.userId).versions
                ? [{ ...write, versionId }]
                : [],
        );
    }

    /** Returns those that something is missing of. Never throws. */
    async #record(
        written: KeptVersion[],
        userId: number | undefined,
    ): Promise<KeptVersion[]> {
        if (written.length === 0) return [];
        const left: KeptVersion[] = [];
        try {
            const kept = await this.services.versionHistory.keptBy(
                written.map(({ entry }) => entry.userId),
            );
            const keepOf = ({ entry }: KeptVersion) => kept.get(entry.userId)!;
            const trims: Trim[] = written.flatMap((write) =>
                write.replaces && keepOf(write) === 0
                    ? [{ entry: write.entry, keep: 0 }]
                    : [],
            );
            const keeping = written.filter((write) => keepOf(write) > 0);
            const recorded: StoredVersion[] = [];
            const created = await this.#createdToRecord(keeping, userId);
            await runWithConcurrencyLimit(
                keeping,
                LOOKUP_CONCURRENCY,
                async (write) => {
                    const { entry, versionId, replaces, size } = write;
                    if (!replaces && !created.has(entry.userId)) return;
                    const own = {
                        entryId: entry.id,
                        entryUuid: entry.uuid,
                        versionId,
                        size: size ?? entry.size ?? 0,
                        userId: userId ?? null,
                        isEarlier: false,
                    };
                    recorded.push(own);
                    if (!replaces) return;
                    try {
                        const { replaced, listed } =
                            await this.#replacedAround(write);
                        recorded.push(...replaced);
                        trims.push({ entry, keep: keepOf(write), listed });
                    } catch (err) {
                        console.warn('[fs] replaced version not read', err);
                        left.push(write);
                    }
                },
            );
            await this.stores.fileVersion.record(recorded);
            void this.#trimOrRetry(trims);
            return left;
        } catch (err) {
            console.warn('[fs] failed to record a version', err);
            return written;
        }
    }

    /**
     * The owners whose new files are recorded, only to know the author: not
     * needed for an owner's own files outside a library.
     */
    async #createdToRecord(
        written: KeptVersion[],
        userId: number | undefined,
    ): Promise<Set<number>> {
        const owners = new Set<number>();
        if (userId === undefined) return owners;
        const created = written.filter(({ replaces }) => !replaces);
        await Promise.all(
            [...new Set(created.map(({ entry }) => entry.userId))].map(
                async (ownerId) => {
                    if (
                        userId !== ownerId ||
                        (await this.services.fileSearch.hasLibrary(ownerId))
                    ) {
                        owners.add(ownerId);
                    }
                },
            ),
        );
        return owners;
    }

    /**
     * The version right below the write's own, and its own if one is above it:
     * versions are in the order their writes began, not ended. Throws when its
     * own isn't listed.
     */
    async #replacedAround({ entry, versionId }: KeptVersion): Promise<{
        replaced: StoredVersion[];
        listed: FileListing;
    }> {
        const listedAt = Date.now();
        const versions: ObjectVersion[] = [];
        let own = -1;
        let after: string | undefined;
        for (let page = 0; page < LOOKUP_PAGES; page++) {
            const listed = await this.#listStored(
                entry,
                LOOKUP_PAGE_SIZE,
                after,
            );
            versions.push(...listed.versions);
            own = versions.findIndex(
                (version) => version.versionId === versionId,
            );
            after = listed.next;
            if (after === undefined || (own !== -1 && versions[own + 1])) break;
        }
        if (own === -1) throw new Error(`version ${versionId} is not listed`);
        return {
            replaced: versions.slice(own || 1, own + 2).map(
                (version): StoredVersion => ({
                    entryId: entry.id,
                    entryUuid: entry.uuid,
                    versionId: version.versionId,
                    size: version.size,
                    userId: null,
                    isEarlier: true,
                    writtenAt: version.modified?.getTime(),
                }),
            ),
            listed: { versions, more: after !== undefined, listedAt },
        };
    }

    #listStored(
        entry: FSEntry,
        limit: number,
        after: string | undefined,
    ): Promise<{ versions: ObjectVersion[]; next?: string }> {
        const s3 = this.stores.s3Object;
        return s3.listObjectVersions(
            {
                bucket: s3.resolveBucket(entry.bucket),
                objectKey: entry.uuid,
                limit,
                ...(after !== undefined ? { after } : {}),
            },
            s3.resolveRegion(entry.bucketRegion),
        );
    }

    /** Never throws. A version left after both goes with the next write. */
    async #trimOrRetry(trims: Trim[]): Promise<void> {
        const left = await this.#trim(trims);
        if (left.length === 0) return;
        setTimeout(() => void this.#retryTrim(left), RECORD_RETRY_MS).unref();
    }

    /** By now a file can have moved, or its owner keep another number. */
    async #retryTrim(ids: number[]): Promise<void> {
        try {
            const found = await this.stores.fsEntry.getEntriesByIds(ids);
            const entries = [...found.values()];
            const kept = await this.services.versionHistory.keptBy(
                entries.map(({ userId }) => userId),
            );
            await this.#trim(
                entries.map((entry) => ({
                    entry,
                    keep: kept.get(entry.userId)!,
                })),
            );
            // They can be deleted by now and still be counted.
            await Promise.all(
                [...kept.keys()].map((ownerId) =>
                    this.services.versionHistory.trimLater(
                        ownerId,
                        RECONCILE_DELAY_MS,
                    ),
                ),
            );
        } catch (err) {
            console.warn('[fs] earlier versions left', err);
        }
    }

    /** Returns the ids of the files it failed for. Never throws. */
    async #trim(trims: Trim[]): Promise<number[]> {
        const left: number[] = [];
        const over: Array<Required<Trim>> = [];
        await runWithConcurrencyLimit(
            trims.filter(({ keep }) => keep !== Infinity),
            LOOKUP_CONCURRENCY,
            async ({ entry, keep, listed: known }) => {
                try {
                    const listed =
                        known && !known.more
                            ? known
                            : await this.#newestVersions(entry);
                    if (surplusOf(listed.versions, keep).length > 0) {
                        over.push({ entry, keep, listed });
                    }
                } catch (err) {
                    console.warn('[fs] earlier versions not read', err);
                    left.push(entry.id);
                }
            },
        );
        try {
            await this.#deleteSurplus(over);
        } catch (err) {
            console.warn('[fs] earlier versions not deleted', err);
            left.push(...over.map(({ entry }) => entry.id));
        }
        return left;
    }

    /**
     * Deletes a file's earlier versions but for the newest `keep`, and what is
     * recorded of any that are gone.
     */
    async trim(
        entry: FSEntry,
        keep: number,
        signal?: AbortSignal,
    ): Promise<void> {
        let listed: FileListing;
        do {
            signal?.throwIfAborted();
            listed = await this.#newestVersions(entry);
            // The file was deleted meanwhile.
            if (!listed.versions[0]?.isCurrent) return;
            await this.#deleteSurplus([{ entry, keep, listed }]);
        } while (listed.more && surplusOf(listed.versions, keep).length > 0);
    }

    async #newestVersions(entry: FSEntry): Promise<FileListing> {
        const listedAt = Date.now();
        const versions: ObjectVersion[] = [];
        let after: string | undefined;
        for (let page = 0; page < TRIM_PAGES; page++) {
            const listed = await this.#listStored(entry, 1000, after);
            versions.push(...listed.versions);
            after = listed.next;
            if (after === undefined) break;
        }
        return { versions, more: after !== undefined, listedAt };
    }

    /**
     * Deletes what each file has beyond its number, and then forgets it. Throws
     * if any of it is still stored.
     */
    async #deleteSurplus(trims: Array<Required<Trim>>): Promise<void> {
        // One without a current version was deleted itself.
        const files = await this.#stillOwned(
            trims.filter(({ listed }) => listed.versions[0]?.isCurrent),
        );
        if (files.length === 0) return;
        const byKey = new Map(files.map((file) => [file.entry.uuid, file]));
        const stored = new Set<string>();
        let failed = 0;
        await Promise.all(
            this.#byLocation(files.map(({ entry }) => entry)).map(
                async ({ bucket, region, entries }) => {
                    const surplus = entries.flatMap(({ uuid }) => {
                        const { listed, keep } = byKey.get(uuid)!;
                        return surplusOf(listed.versions, keep).map(
                            ({ versionId }) => ({ objectKey: uuid, versionId }),
                        );
                    });
                    const deletable = await this.#withIdsOfTheirOwn(
                        surplus,
                        bucket,
                        region,
                    );
                    const toDelete = new Set(deletable);
                    const undeleted = await this.stores.s3Object.deleteVersions(
                        bucket,
                        deletable,
                        region,
                    );
                    for (const { objectKey, versionId } of [
                        ...undeleted,
                        ...surplus.filter((one) => !toDelete.has(one)),
                    ])
                        stored.add(`${objectKey}/${versionId}`);
                    failed += undeleted.length;
                },
            ),
        );
        await this.stores.fileVersion.forgetAllBut(
            files.map(({ entry, keep, listed }) => {
                const ids = listed.versions.map(({ versionId }) => versionId);
                const deleted = new Set(
                    ids
                        .slice(1 + keep)
                        .filter((id) => !stored.has(`${entry.uuid}/${id}`)),
                );
                return {
                    entryId: entry.id,
                    kept: ids.filter((id) => !deleted.has(id)),
                    deleted: [...deleted],
                    ...(listed.more ? {} : { listedAt: listed.listedAt }),
                };
            }),
        );
        if (failed > 0) {
            throw new Error(`${failed} versions could not be deleted`);
        }
    }

    /**
     * Without those that have moved to another account, which can keep more,
     * and has them looked at itself.
     */
    async #stillOwned(trims: Array<Required<Trim>>): Promise<typeof trims> {
        if (
            trims.every(
                ({ listed, keep }) =>
                    surplusOf(listed.versions, keep).length === 0,
            )
        ) {
            return trims;
        }
        const entries = await this.stores.fsEntry.getEntriesByUuidsFromPrimary(
            trims.map(({ entry }) => entry.uuid),
        );
        const owners = new Map(
            entries.map(({ uuid, userId }) => [uuid, userId]),
        );
        return trims.filter(
            ({ entry }) => owners.get(entry.uuid) === entry.userId,
        );
    }

    /**
     * Those of `versions` that no write can take the id of. One from before the
     * bucket kept versions is called "null", and so is all that is written once
     * it stops: deleting that could delete what was just written.
     */
    async #withIdsOfTheirOwn(
        versions: StoredObjectVersion[],
        bucket: string,
        region: string,
    ): Promise<StoredObjectVersion[]> {
        const named = versions.filter(({ versionId }) =>
            isKeptVersion(versionId),
        );
        if (named.length === versions.length) return versions;
        const versioning = await this.stores.s3Object.bucketVersioning(
            bucket,
            region,
            { isFresh: true },
        );
        return versioning === 'enabled' ? versions : named;
    }

    #byLocation(
        entries: FSEntry[],
    ): Array<{ bucket: string; region: string; entries: FSEntry[] }> {
        const s3 = this.stores.s3Object;
        const locations = new Map<
            string,
            { bucket: string; region: string; entries: FSEntry[] }
        >();
        for (const entry of entries) {
            const bucket = s3.resolveBucket(entry.bucket);
            const region = s3.resolveRegion(entry.bucketRegion);
            const key = JSON.stringify([bucket, region]);
            const location = locations.get(key) ?? {
                bucket,
                region,
                entries: [],
            };
            location.entries.push(entry);
            locations.set(key, location);
        }
        return [...locations.values()];
    }

    /**
     * What writing over each of `entries` takes off its owner's storage, by
     * uuid, where what it replaces is kept: only an older version that makes
     * room for it. Others are left out.
     */
    async freedWhereKept(entries: FSEntry[]): Promise<Map<string, number>> {
        const s3 = this.stores.s3Object;
        const freed = new Map<string, number>();
        const on = entries.filter(
            (entry) => fileLibraryFor(this.config, entry.userId).versions,
        );
        if (on.length === 0) return freed;
        const [kept, versioned] = await Promise.all([
            this.services.versionHistory.keptBy(on.map(({ userId }) => userId)),
            Promise.all(
                this.#byLocation(on).map(async (location) => {
                    try {
                        const versioning = await s3.bucketVersioning(
                            location.bucket,
                            location.region,
                        );
                        return versioning === 'enabled' ? location.entries : [];
                    } catch (err) {
                        // The write itself says what is wrong with the store.
                        console.warn('[fs] bucket versioning not read', err);
                        return [];
                    }
                }),
            ),
        ]);
        const byNumber = new Map<number, FSEntry[]>();
        for (const entry of versioned.flat()) {
            const keep = kept.get(entry.userId)!;
            if (keep === 0) continue;
            freed.set(entry.uuid, 0);
            if (keep === Infinity) continue;
            byNumber.set(keep, [...(byNumber.get(keep) ?? []), entry]);
        }
        await Promise.all(
            [...byNumber].map(async ([keep, files]) => {
                const surplus = await this.stores.fileVersion.getSurplusBytes(
                    files.map(({ id }) => id),
                    keep,
                );
                for (const { id, uuid } of files) {
                    freed.set(uuid, surplus.get(id) ?? 0);
                }
            }),
        );
        return freed;
    }

    /**
     * One page of the file's versions, newest first. An earlier one is among
     * them once it is recorded, which is also what counts it as storage.
     */
    async list(
        entry: FSEntry,
        options: { limit?: unknown; cursor?: unknown } = {},
    ): Promise<PageResult<FileVersion>> {
        const limit =
            normalizeLimit(options.limit, { cap: MAX_PAGE_SIZE }) ??
            DEFAULT_PAGE_SIZE;
        const position = this.#openPosition(entry, options.cursor);
        const { keep, ...at } = await this.#locate(entry);
        if (hasNoBackingS3Object(entry)) return { items: [] };

        const listed = position?.listed ?? 0;
        // More can be stored for a while.
        const left = keep + 1 - listed;
        if (left <= 0) return { items: [] };
        const { versions, next } = await this.#readVersions(
            at,
            Math.min(limit, left),
            position,
        );
        const recorded = await this.#recordedOf(entry, versions);
        const usernames = await this.#usernamesOf(recorded);
        const cursor = sealCursor(
            next && versions.length < left
                ? {
                      file: entry.uuid,
                      ...next,
                      listed: listed + versions.length,
                  }
                : undefined,
            this.config.jwt_secret_v2,
        );
        return {
            items: versions
                .filter(
                    ({ versionId, isCurrent }) =>
                        isCurrent || recorded.has(versionId),
                )
                .map((version) => {
                    const username = usernames.get(version.versionId);
                    return {
                        id: version.versionId,
                        modified: Math.floor(modifiedMs(version) / 1000),
                        size: version.size,
                        isCurrent: version.isCurrent,
                        user: username ? { username } : null,
                        archived: version.archived,
                    };
                }),
            ...(cursor ? { cursor } : {}),
        };
    }

    /** Streams one version, as `FSService.readContent` does the current one. */
    async read(
        entry: FSEntry,
        versionId: string,
        options: { range?: string } = {},
    ): Promise<GetObjectResult> {
        const { bucket, objectKey, region } = await this.#locateVersion(
            entry,
            versionId,
        );
        const content = await this.#onVersion(() =>
            this.stores.s3Object.getObjectStream(
                { bucket, objectKey, versionId, range: options.range },
                region,
            ),
        );
        this.services.fs.announceRead(entry);
        return content;
    }

    /**
     * Makes an earlier version the current one by writing it again, so what it
     * replaces stays in the history: refused where it would not. Returns the
     * entry as it is after.
     */
    async restore(
        userId: number,
        entry: FSEntry,
        versionId: string,
        storageAllowanceMax?: number,
    ): Promise<FSEntry> {
        const { bucket, objectKey, region } = await this.#locateVersion(
            entry,
            versionId,
            { toWrite: true },
        );
        return this.#onVersion(async () => {
            const { size, contentType, archived } =
                await this.stores.s3Object.headObject(
                    bucket,
                    objectKey,
                    region,
                    versionId,
                );
            if (archived) throw versionArchived();
            if (size === null) throw new Error('File version has no size');
            return this.services.fs.restoreVersion(
                userId,
                entry,
                { versionId, size, contentType },
                storageAllowanceMax,
            );
        });
    }

    /** Where the file's versions are, and how many earlier ones it has. */
    async #locate(
        entry: FSEntry,
        { toWrite = false }: { toWrite?: boolean } = {},
    ): Promise<{
        bucket: string;
        objectKey: string;
        region: string;
        keep: number;
    }> {
        if (entry.isDir || entry.isSymlink || entry.isShortcut) {
            throw new HttpError(400, 'Only files have versions', {
                legacyCode: 'bad_request',
            });
        }
        const at = await this.assertVersioned(entry, { toWrite });
        return { ...at, objectKey: entry.uuid };
    }

    /** As above, for one version: refuses one that `list` would not show. */
    async #locateVersion(
        entry: FSEntry,
        versionId: string,
        options: { toWrite?: boolean } = {},
    ): Promise<{ bucket: string; objectKey: string; region: string }> {
        const at = await this.#locate(entry, options);
        if (!(await this.#isListed(entry, versionId))) throw versionNotFound();
        return at;
    }

    async #isListed(entry: FSEntry, versionId: string): Promise<boolean> {
        if (!versionId || versionId.length > MAX_VERSION_ID_LENGTH) {
            return false;
        }
        const store = this.stores.fileVersion;
        for (const primary of [false, true]) {
            const recorded = await store.getRecorded(entry.id, [versionId], {
                primary,
            });
            if (recorded.has(versionId)) return true;
        }
        const { versions } = await this.#listStored(entry, 1, undefined);
        return versions.some(
            (version) => version.versionId === versionId && version.isCurrent,
        );
    }

    /**
     * Refused where the file's owner keeps no versions, its bucket has none or,
     * `toWrite`, where it isn't known to keep what a write replaces.
     */
    async assertVersioned(
        entry: Pick<FSEntry, 'userId' | 'bucket' | 'bucketRegion'>,
        { toWrite }: { toWrite: boolean },
    ): Promise<{ bucket: string; region: string; keep: number }> {
        const s3 = this.stores.s3Object;
        const bucket = s3.resolveBucket(entry.bucket);
        const region = s3.resolveRegion(entry.bucketRegion);
        const [versioning, kept] = await Promise.all([
            s3.bucketVersioning(bucket, region),
            this.services.versionHistory.keptBy([entry.userId]),
        ]);
        const keep = kept.get(entry.userId)!;
        if (
            keep === 0 ||
            (toWrite ? versioning !== 'enabled' : versioning === 'none')
        ) {
            throw versionsUnavailable();
        }
        return { bucket, region, keep };
    }

    async #onVersion<T>(use: () => Promise<T>): Promise<T> {
        try {
            return await use();
        } catch (err) {
            if (err instanceof HttpError) throw err;
            if (isArchivedObjectError(err)) throw versionArchived(err);
            if (isInvalidRangeError(err)) {
                throw new HttpError(416, 'Requested range not satisfiable', {
                    legacyCode: 'bad_request',
                    cause: err,
                });
            }
            if (isMissingVersionError(err)) throw versionNotFound(err);
            throw err;
        }
    }

    /**
     * Up to `limit` versions after `position`, and where the rest start. The
     * store is asked from the start of its own page and skipped through, as not
     * every store resumes in the middle of one key.
     */
    async #readVersions(
        at: { bucket: string; objectKey: string; region: string },
        limit: number,
        position: ListPosition | undefined,
    ): Promise<{
        versions: ObjectVersion[];
        next?: Omit<ListPosition, 'listed'>;
    }> {
        const { region, ...object } = at;
        const versions: ObjectVersion[] = [];
        let page = position?.page;
        let resumeFrom = position;
        let last: Omit<ListPosition, 'listed'> | undefined;
        for (;;) {
            const listed = await this.stores.s3Object.listObjectVersions(
                { ...object, after: page },
                region,
            );
            const rest = resumeFrom
                ? versionsFrom(listed.versions, resumeFrom)
                : listed.versions;
            if (rest) resumeFrom = undefined;
            for (const version of rest ?? []) {
                if (versions.length === limit) {
                    return { versions, next: last };
                }
                versions.push(version);
                last = {
                    page,
                    after: version.versionId,
                    modified: modifiedMs(version),
                };
            }
            if (!listed.next) return { versions };
            page = listed.next;
        }
    }

    /** The cursor names its file, so another file's is refused. */
    #openPosition(entry: FSEntry, cursor: unknown): ListPosition | undefined {
        if (cursor === undefined || cursor === null || cursor === '') {
            return undefined;
        }
        const secret = this.config.jwt_secret_v2;
        const { file, page, after, modified, listed } =
            (secret
                ? unsealCursor(String(cursor), secret)
                : decodeCursor(String(cursor))) ?? {};
        if (
            file !== entry.uuid ||
            typeof after !== 'string' ||
            typeof modified !== 'number' ||
            typeof listed !== 'number' ||
            (page !== undefined && typeof page !== 'string')
        ) {
            throw new HttpError(400, 'invalid cursor', {
                legacyCode: 'bad_request',
            });
        }
        return { page: page as string | undefined, after, modified, listed };
    }

    /**
     * Which of `versions` are recorded, with their authors. The current one may
     * not be: it is at the latest when it is replaced.
     */
    async #recordedOf(
        entry: FSEntry,
        versions: ObjectVersion[],
    ): Promise<Map<string, number | null>> {
        const store = this.stores.fileVersion;
        const recorded = await store.getRecorded(
            entry.id,
            versions.map(({ versionId }) => versionId),
        );
        const lagging = versions.filter(
            (version) =>
                !recorded.has(version.versionId) &&
                (!version.isCurrent ||
                    Date.now() - modifiedMs(version) < REPLICA_LAG_MS),
        );
        const late = await store.getRecorded(
            entry.id,
            lagging.map(({ versionId }) => versionId),
            { primary: true },
        );
        return new Map([...recorded, ...late]);
    }

    /** Usernames by version id. */
    async #usernamesOf(
        authors: Map<string, number | null>,
    ): Promise<Map<string, string>> {
        const users = await this.stores.user.getByIds([
            ...new Set([...authors.values()].filter((id) => id !== null)),
        ]);
        return new Map(
            [...authors].flatMap(([versionId, userId]) => {
                const username =
                    userId === null ? undefined : users.get(userId)?.username;
                return username ? [[versionId, username] as const] : [];
            }),
        );
    }
}

/**
 * Those of a file's versions, newest first, that go when the newest `keep`
 * earlier ones stay.
 */
const surplusOf = (versions: ObjectVersion[], keep: number): ObjectVersion[] =>
    versions.slice(1 + keep);

const modifiedMs = ({ modified }: ObjectVersion): number =>
    modified?.getTime() ?? 0;

/**
 * What follows `after` on a page of the store, newest first. If it was deleted
 * since, the versions no newer than it was, which can repeat one of the same
 * second. Null if they start on a later page.
 */
const versionsFrom = (
    versions: ObjectVersion[],
    { after, modified }: ListPosition,
): ObjectVersion[] | null => {
    const at = versions.findIndex(({ versionId }) => versionId === after);
    if (at !== -1) return versions.slice(at + 1);
    const older = versions.findIndex(
        (version) => modifiedMs(version) <= modified,
    );
    return older === -1 ? null : versions.slice(older);
};

export const versionsUnavailable = (): HttpError =>
    new HttpError(400, 'Versions are not kept for this file', {
        legacyCode: 'versions_unavailable',
    });

const versionNotFound = (cause?: unknown): HttpError =>
    new HttpError(404, 'Version not found', {
        legacyCode: 'version_not_found',
        cause,
    });

const versionArchived = (cause?: unknown): HttpError =>
    new HttpError(409, 'Version is archived and cannot be read', {
        legacyCode: 'version_archived',
        cause,
    });
