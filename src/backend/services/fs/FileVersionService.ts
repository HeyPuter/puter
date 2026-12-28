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
import type { puterStores } from '../../stores/index.js';
import type {
    GetObjectResult,
    ObjectVersion,
} from '../../stores/fs/s3Types.js';
import type { LayerInstances } from '../../types.js';
import { runWithConcurrencyLimit } from '../../util/concurrency.js';
import { fileLibraryFor, fileLibrarySwitches } from '../../util/fileLibrary.js';
import {
    decodeCursor,
    normalizeLimit,
    sealCursor,
    unsealCursor,
    type PageResult,
} from '../../util/pagination.js';
import type { puterServices } from '../index.js';
import { PuterService } from '../types.js';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
/** How long a replica may lack a row the primary has. */
const REPLICA_LAG_MS = 60_000;
const MAX_VERSION_ID_LENGTH = 1024;

/** How far apart writes to one file may record what they stored. */
const SAME_MOMENT_MS = 60_000;
/** Files whose earlier version is looked up at a time. */
const LOOKUP_CONCURRENCY = 8;

/** A file just written, and what the bucket called the version it stored. */
export interface WrittenVersion {
    entry: FSEntry;
    versionId?: string;
    /** Whether it went over what the file held before. */
    replaces: boolean;
    /** Unless it is what `entry` says. */
    size?: number;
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
}

/**
 * A file's history. The object store keeps the versions; here they are listed,
 * read and restored, and matched to who wrote them. Callers check for write
 * access first. Nothing here goes through the live file's read path, which
 * takes a missing object to mean the file is gone.
 */
export class FileVersionService extends PuterService {
    declare protected stores: LayerInstances<typeof puterStores>;
    declare protected services: LayerInstances<typeof puterServices>;

    /** On for some account at least. */
    get enabled(): boolean {
        return fileLibrarySwitches(this.config).versions;
    }

    /**
     * Records versions just written, where the owner has versions on. One that
     * replaced another always is: what it replaced counts towards the owner's
     * storage from then on. A new file is recorded for its author's sake alone,
     * so not when its owner wrote it outside a library. Never throws: the write
     * is done.
     */
    async noteWritten(
        written: WrittenVersion[],
        userId = actingUserId(),
    ): Promise<void> {
        const created: StoredVersion[] = [];
        const replacing = new Map<number, StoredVersion>();
        const outdone: StoredVersion[] = [];
        for (const { entry, versionId, replaces, size } of written) {
            if (
                !isKeptVersion(versionId) ||
                !fileLibraryFor(this.config, entry.userId).versions
            ) {
                continue;
            }
            const version = {
                entryId: entry.id,
                entryUuid: entry.uuid,
                versionId,
                ownerId: entry.userId,
                size: size ?? entry.size ?? 0,
                userId: userId ?? null,
            };
            if (!replaces) {
                if (userId !== undefined) created.push(version);
                continue;
            }
            const before = replacing.get(entry.id);
            if (before) outdone.push(before);
            replacing.set(entry.id, version);
        }
        try {
            const store = this.stores.fileVersion;
            await Promise.all([
                this.#recordCreated(created),
                store.record(outdone, { isCurrent: false }),
                this.#recordReplacing([...replacing.values()], written),
            ]);
        } catch (err) {
            console.warn('[fs] failed to record a version', err);
        }
    }

    async #recordCreated(versions: StoredVersion[]): Promise<void> {
        const recorded = new Set<number>();
        await Promise.all(
            [...new Set(versions.map(({ ownerId }) => ownerId))].map(
                async (ownerId) => {
                    if (
                        versions[0]!.userId !== ownerId ||
                        (await this.services.fileSearch.hasLibrary(ownerId))
                    ) {
                        recorded.add(ownerId);
                    }
                },
            ),
        );
        await this.stores.fileVersion.record(
            versions.filter(({ ownerId }) => recorded.has(ownerId)),
            { isCurrent: true },
        );
    }

    /**
     * The first time something replaces what a file held, what that was is
     * looked up in the object store. Anything older is left out: it was written
     * before versions were on for the owner.
     */
    async #recordReplacing(
        versions: StoredVersion[],
        written: WrittenVersion[],
    ): Promise<void> {
        const { fileVersion: store, s3Object: s3 } = this.stores;
        const unknown = await store.replace(versions);
        const earlier: StoredVersion[] = [];
        await runWithConcurrencyLimit(
            unknown,
            LOOKUP_CONCURRENCY,
            async (version) => {
                const { entry } = written.find(
                    (item) => item.entry.id === version.entryId,
                )!;
                const { versions: stored } = await s3.listObjectVersions(
                    {
                        bucket: s3.resolveBucket(entry.bucket),
                        objectKey: entry.uuid,
                    },
                    s3.resolveRegion(entry.bucketRegion),
                );
                const at = stored.findIndex(
                    ({ versionId }) => versionId === version.versionId,
                );
                if (at === -1) return;
                for (const replaced of stored.slice(at + 1)) {
                    earlier.push({
                        ...version,
                        versionId: replaced.versionId,
                        size: replaced.size,
                        userId: null,
                    });
                    // One this recent may be of a write at the same moment,
                    // which won't look further itself.
                    if (Date.now() - modifiedMs(replaced) > SAME_MOMENT_MS) {
                        break;
                    }
                }
            },
        );
        await store.record(earlier, { isCurrent: false });
    }

    /**
     * Sets right what writes to one file at the same moment, or a failed
     * record, left behind: `live` is what its key holds once they settled.
     */
    async settleCurrent(
        entry: FSEntry,
        live: { versionId?: string; size: number },
    ): Promise<void> {
        const { versionId, size } = live;
        if (
            !isKeptVersion(versionId) ||
            !fileLibraryFor(this.config, entry.userId).versions
        ) {
            return;
        }
        const store = this.stores.fileVersion;
        const version = { entryId: entry.id, versionId, size };
        if (await store.isCurrent(version)) return;
        const row: StoredVersion = {
            ...version,
            entryUuid: entry.uuid,
            ownerId: entry.userId,
            userId: null,
        };
        await this.#recordReplacing(
            [row],
            [{ entry, versionId, replaces: true }],
        );
        await store.makeCurrent(version);
    }

    /**
     * Those of `entries` whose bucket keeps what a write over them replaces,
     * for an owner with versions on: it goes on taking up their storage.
     */
    async keepingReplaced(entries: FSEntry[]): Promise<Set<string>> {
        const s3 = this.stores.s3Object;
        const byLocation = new Map<string, FSEntry[]>();
        for (const entry of entries) {
            if (!fileLibraryFor(this.config, entry.userId).versions) continue;
            const key = JSON.stringify([
                s3.resolveBucket(entry.bucket),
                s3.resolveRegion(entry.bucketRegion),
            ]);
            byLocation.set(key, [...(byLocation.get(key) ?? []), entry]);
        }
        const keeping = new Set<string>();
        await Promise.all(
            [...byLocation].map(async ([key, stored]) => {
                const [bucket, region] = JSON.parse(key) as [string, string];
                try {
                    if (
                        (await s3.bucketVersioning(bucket, region)) !==
                        'enabled'
                    ) {
                        return;
                    }
                } catch (err) {
                    // The write itself says what is wrong with the store.
                    console.warn('[fs] bucket versioning not read', err);
                    return;
                }
                for (const { uuid } of stored) keeping.add(uuid);
            }),
        );
        return keeping;
    }

    /** One page of the file's versions, newest first. */
    async list(
        entry: FSEntry,
        options: { limit?: unknown; cursor?: unknown } = {},
    ): Promise<PageResult<FileVersion>> {
        const limit =
            normalizeLimit(options.limit, { cap: MAX_PAGE_SIZE }) ??
            DEFAULT_PAGE_SIZE;
        const position = this.#openPosition(entry, options.cursor);
        const at = await this.#locate(entry);
        if (hasNoBackingS3Object(entry)) return { items: [] };

        const { versions, next } = await this.#readVersions(
            at,
            limit,
            position,
        );
        const usernames = await this.#authorsOf(entry, versions);
        const cursor = sealCursor(
            next && { file: entry.uuid, ...next },
            this.config.jwt_secret_v2,
        );
        return {
            items: versions.map((version) => {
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
        const { bucket, objectKey, region } = await this.#locate(entry);
        const content = await this.#onVersion(versionId, () =>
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
        const { bucket, objectKey, region } = await this.#locate(entry, {
            toWrite: true,
        });
        return this.#onVersion(versionId, async () => {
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

    /** Where the file's versions are. Refused where none are kept. */
    async #locate(
        entry: FSEntry,
        { toWrite = false }: { toWrite?: boolean } = {},
    ): Promise<{ bucket: string; objectKey: string; region: string }> {
        if (entry.isDir || entry.isSymlink || entry.isShortcut) {
            throw new HttpError(400, 'Only files have versions', {
                legacyCode: 'bad_request',
            });
        }
        const at = await this.assertVersioned(entry, { toWrite });
        return { ...at, objectKey: entry.uuid };
    }

    /**
     * Refused where the file's bucket has no versions or, `toWrite`, where it
     * isn't known to keep what a write replaces.
     */
    async assertVersioned(
        entry: Pick<FSEntry, 'bucket' | 'bucketRegion'>,
        { toWrite }: { toWrite: boolean },
    ): Promise<{ bucket: string; region: string }> {
        const s3 = this.stores.s3Object;
        const bucket = s3.resolveBucket(entry.bucket);
        const region = s3.resolveRegion(entry.bucketRegion);
        const versioning = await s3.bucketVersioning(bucket, region);
        if (toWrite ? versioning !== 'enabled' : versioning === 'none') {
            throw versionsUnavailable();
        }
        return { bucket, region };
    }

    async #onVersion<T>(versionId: string, use: () => Promise<T>): Promise<T> {
        if (!versionId || versionId.length > MAX_VERSION_ID_LENGTH) {
            throw versionNotFound();
        }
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
    ): Promise<{ versions: ObjectVersion[]; next?: ListPosition }> {
        const { region, ...object } = at;
        const versions: ObjectVersion[] = [];
        let page = position?.page;
        let resumeFrom = position;
        let last: ListPosition | undefined;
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
        const { file, page, after, modified } =
            (secret
                ? unsealCursor(String(cursor), secret)
                : decodeCursor(String(cursor))) ?? {};
        if (
            file !== entry.uuid ||
            typeof after !== 'string' ||
            typeof modified !== 'number' ||
            (page !== undefined && typeof page !== 'string')
        ) {
            throw new HttpError(400, 'invalid cursor', {
                legacyCode: 'bad_request',
            });
        }
        return { page: page as string | undefined, after, modified };
    }

    /** Usernames by version id. */
    async #authorsOf(
        entry: FSEntry,
        versions: ObjectVersion[],
    ): Promise<Map<string, string>> {
        const store = this.stores.fileVersion;
        const authors = await store.getAuthors(
            entry.id,
            versions.map(({ versionId }) => versionId),
        );
        const recent = versions.filter(
            (version) =>
                !authors.has(version.versionId) &&
                Date.now() - modifiedMs(version) < REPLICA_LAG_MS,
        );
        const lagging = await store.getAuthors(
            entry.id,
            recent.map(({ versionId }) => versionId),
            { primary: true },
        );
        for (const [versionId, userId] of lagging) {
            authors.set(versionId, userId);
        }
        const users = await this.stores.user.getByIds([
            ...new Set(authors.values()),
        ]);
        return new Map(
            [...authors].flatMap(([versionId, userId]) => {
                const username = users.get(userId)?.username;
                return username ? [[versionId, username] as const] : [];
            }),
        );
    }
}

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
