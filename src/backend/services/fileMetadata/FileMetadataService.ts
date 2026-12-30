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

import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { EventKey, EventMap } from '../../clients/event/types.js';
import { makeActor } from '../../core/actor.js';
import { HttpError } from '../../core/http/HttpError.js';
import { recordStorageOps } from '../../core/storageOps.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type {
    EmbeddedMetadata,
    FileMetadataRow,
    MetadataValue,
    MetadataWrite,
} from '../../stores/fileMetadata/types.js';
import { runWithConcurrencyLimit } from '../../util/concurrency.js';
import { fileLibraryFor } from '../../util/fileLibrary.js';
import { STORAGE_OP_COSTS } from '../metering/costs.js';
import { PuterService } from '../types.js';
import { effectiveMetadata } from './effectiveMetadata.js';
import {
    applyMetadataChanges,
    assertCallFits,
    boundEmbedded,
    type MetadataChange,
    metadataWriteUnits,
    withoutIdleNulls,
} from './metadataRules.js';
import {
    FILE_METADATA_SCAN_TASK,
    type FileMetadataScanPayload,
    SCANNED_FILE_NAME,
} from './scanTask.js';

export type {
    EmbeddedMetadata,
    MetadataValue,
} from '../../stores/fileMetadata/types.js';

/**
 * Times a write is worked out again after someone else's landed first. One of
 * them lands each time, so this many people can edit an entry at once.
 */
const WRITE_ATTEMPTS = 8;
/** Longest wait before the second try; later ones wait up to that much more. */
const WRITE_RETRY_MS = 50;
/** Rows written in one transaction. */
const WRITE_BATCH = 100;

/** Files looked at together to see whether they were read. */
const UNREAD_CONCURRENCY = 16;

/** The metadata one page of a listing carries. */
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
/** Entries whose metadata is read without asking how much it is. */
const UNMEASURED_ENTRIES = 100;

/** How many of `sizes`, from the first, fit a page: one at the least. */
const fitOnePage = (sizes: number[]): number => {
    let bytes = 0;
    const end = sizes.findIndex((size, index) => {
        bytes += size;
        return bytes > MAX_PAGE_BYTES && index > 0;
    });
    return end === -1 ? sizes.length : end;
};

/** What `set` did for one entry. */
export type MetadataSetResult =
    | { entry: FSEntry; values: Record<string, MetadataValue> }
    | { entry: FSEntry; error: HttpError };

export interface ScannableFile {
    uuid: string;
    name: string;
    bucket: string | null;
    bucketRegion: string | null;
    /** ETag of the bytes its embedded metadata was read from. */
    contentKey: string | null;
}

const goneError = () =>
    new HttpError(404, 'Subject does not exist', {
        legacyCode: 'subject_does_not_exist',
    });

/** Some stores quote an ETag and some don't, or mark it weak. */
const bareETag = (etag: string): string =>
    etag.replace(/^W\//u, '').replaceAll('"', '');

/**
 * Metadata on files and folders: what people set and what a file says itself. A
 * folder's is its own, and says nothing about what is inside it.
 */
export class FileMetadataService extends PuterService {
    // -- Reading ----------------------------------------------------------

    /**
     * What the fields of each entry read as, by uuid. Entries without any are
     * left out. The caller has checked the entries may be read.
     */
    async getValuesFor(
        entries: FSEntry[],
    ): Promise<Map<string, Record<string, MetadataValue>>> {
        const found = new Map<string, Record<string, MetadataValue>>();
        if (entries.length === 0) return found;
        const rows = await this.stores.fileMetadata.getRows(
            entries.map((entry) => entry.id),
        );
        for (const entry of entries) {
            const { values } = effectiveMetadata(rows.get(entry.id));
            if (Object.keys(values).length > 0) found.set(entry.uuid, values);
        }
        return found;
    }

    /**
     * `getValuesFor`, for the first `count` of `entries` only: as many as one
     * page has room for.
     */
    async getValuesForPage(entries: FSEntry[]): Promise<{
        values: Map<string, Record<string, MetadataValue>>;
        count: number;
    }> {
        let within = entries;
        if (entries.length > UNMEASURED_ENTRIES) {
            const lengths = await this.stores.fileMetadata.getLengths(
                entries.map((entry) => entry.id),
            );
            within = entries.slice(
                0,
                fitOnePage(entries.map(({ id }) => lengths.get(id) ?? 0)),
            );
        }
        const values = await this.getValuesFor(within);
        const count = fitOnePage(
            within.map(({ uuid }) => {
                const own = values.get(uuid);
                return own ? Buffer.byteLength(JSON.stringify(own)) : 0;
            }),
        );
        return { values, count };
    }

    /** An entry's values, and the names of those the file itself supplied. */
    async describe(entry: FSEntry): Promise<{
        values: Record<string, MetadataValue>;
        embedded: string[];
    }> {
        const rows = await this.stores.fileMetadata.getRows([entry.id]);
        return effectiveMetadata(rows.get(entry.id));
    }

    // -- Writing ----------------------------------------------------------

    /**
     * Apply `changes` to each entry; results are in the order given. One that
     * can't take them doesn't keep the others from changing, but nothing is
     * written if all of them would hold too much together. The caller has
     * checked write access.
     */
    async set(
        entries: FSEntry[],
        changes: ReadonlyMap<string, MetadataChange>,
        actorUserId: number | null,
    ): Promise<MetadataSetResult[]> {
        const results = new Map<number, MetadataSetResult>();
        const written: FSEntry[] = [];
        // By id, so that two calls sharing entries lock their rows in one order.
        let pending = [
            ...new Map(entries.map((entry) => [entry.id, entry])).values(),
        ].sort((a, b) => a.id - b.id);
        for (let tries = 0; pending.length > 0; tries++) {
            if (tries === WRITE_ATTEMPTS) {
                for (const entry of pending) {
                    results.set(entry.id, {
                        entry,
                        error: new HttpError(
                            409,
                            'Someone else is changing this item; try again',
                            { legacyCode: 'conflict' },
                        ),
                    });
                }
                break;
            }
            // Bulk edits of the same files would otherwise keep in step.
            if (tries > 0) await delay(Math.random() * WRITE_RETRY_MS * tries);
            pending = await this.#setOnce(
                entries,
                pending,
                changes,
                actorUserId,
                results,
                written,
            );
        }
        if (written.length > 0) {
            await this.services.fileSearch.indexNow(written);
            for (const entry of written) {
                this.#emit('fs.metadata.updated', { entry, actorUserId });
            }
        }
        return entries.map((entry) => results.get(entry.id)!);
    }

    /**
     * One try at `entries`, of those `named`. Returns those that changed under
     * it.
     */
    async #setOnce(
        named: FSEntry[],
        entries: FSEntry[],
        changes: ReadonlyMap<string, MetadataChange>,
        actorUserId: number | null,
        results: Map<number, MetadataSetResult>,
        written: FSEntry[],
    ): Promise<FSEntry[]> {
        const { fileMetadata } = this.stores;
        const rows = await fileMetadata.getLiveRows(entries);
        const planned: Array<{
            result: MetadataSetResult;
            write: MetadataWrite;
        }> = [];
        // In the order given, in which their rows are to be locked.
        const plans = await runWithConcurrencyLimit(
            entries,
            UNREAD_CONCURRENCY,
            (entry) =>
                this.#plan(entry, rows.get(entry.id), changes, actorUserId),
        );
        if (written.length === 0) {
            const held = new Map(
                plans.map(({ result }) => [
                    result.entry.id,
                    'values' in result ? result.values : {},
                ]),
            );
            // One named twice is answered twice.
            assertCallFits(named.map(({ id }) => held.get(id) ?? {}));
        }
        for (const { result, write } of plans) {
            if (write) planned.push({ result, write });
            else results.set(result.entry.id, result);
        }
        const again: FSEntry[] = [];
        for (let i = 0; i < planned.length; i += WRITE_BATCH) {
            const batch = planned.slice(i, i + WRITE_BATCH);
            const took = await fileMetadata.writeRows(
                batch.map(({ write }) => write),
            );
            batch.forEach(({ result, write }, index) => {
                const { entry } = result;
                if (!took[index]) {
                    again.push(entry);
                    return;
                }
                recordStorageOps('metadataWrite', metadataWriteUnits(write));
                written.push(entry);
                results.set(entry.id, result);
            });
        }
        return again;
    }

    /** What `changes` do to `entry`, and the write it takes unless it has them. */
    async #plan(
        entry: FSEntry,
        row: FileMetadataRow | null | undefined,
        changes: ReadonlyMap<string, MetadataChange>,
        actorUserId: number | null,
    ): Promise<{ result: MetadataSetResult; write?: MetadataWrite }> {
        if (row === undefined) return { result: { entry, error: goneError() } };
        const embedded = row?.embedded ?? null;
        const contentKey = row?.contentKey ?? null;
        try {
            const all = applyMetadataChanges(changes, row);
            let custom = withoutIdleNulls(all, embedded);
            // A field cleared before the file was read stays cleared after.
            if (
                !isDeepStrictEqual(custom, all) &&
                (await this.isUnread({ ...entry, contentKey }))
            ) {
                custom = withoutIdleNulls(all, embedded, { isUnread: true });
            }
            const { values } = effectiveMetadata({ custom, embedded });
            const result = { entry, values };
            if (isDeepStrictEqual(custom, row?.custom ?? {})) return { result };
            return {
                result,
                write: {
                    entryId: entry.id,
                    entryUuid: entry.uuid,
                    revision: row?.revision ?? null,
                    custom,
                    embedded,
                    contentKey,
                    updatedBy: actorUserId,
                },
            };
        } catch (err) {
            if (!(err instanceof HttpError)) throw err;
            return { result: { entry, error: err } };
        }
    }

    /**
     * Store what was read from `entry`'s bytes, `fields` being standard ones
     * and any others by the name they get here. `contentKey` is the bytes'
     * ETag, stored even if they said nothing, so they aren't read again; false,
     * and nothing stored, once the entry holds others.
     */
    async setEmbedded(
        entry: FSEntry,
        embedded: EmbeddedMetadata,
        contentKey: string,
        { isFree = false }: { isFree?: boolean } = {},
    ): Promise<boolean> {
        if (!fileLibraryFor(this.config, entry.userId).metadata) return false;
        const { fileMetadata, s3Object } = this.stores;
        const key = bareETag(contentKey);
        const found = boundEmbedded(embedded);
        const isEmpty = Object.keys(found.fields).length === 0 && !found.gps;
        const stored = isEmpty ? null : found;
        for (let tries = 0; tries < WRITE_ATTEMPTS; tries++) {
            // Read before the object: a write for newer bytes that lands after
            // this moves the revision.
            const row = (
                await fileMetadata.getRows([entry.id], { primary: true })
            ).get(entry.id);
            const live = await s3Object.headObjectETag(
                s3Object.resolveBucket(entry.bucket),
                entry.uuid,
                s3Object.resolveRegion(entry.bucketRegion),
            );
            if (live === null || bareETag(live) !== key) return false;
            const custom = withoutIdleNulls(row?.custom ?? {}, stored);
            if (
                row?.contentKey === key &&
                isDeepStrictEqual(row.embedded, stored) &&
                isDeepStrictEqual(row.custom, custom)
            ) {
                return true;
            }
            const write: MetadataWrite = {
                entryId: entry.id,
                entryUuid: entry.uuid,
                revision: row?.revision ?? null,
                custom,
                embedded: stored,
                contentKey: key,
            };
            const [took] = await fileMetadata.writeRows([write]);
            if (!took) continue;
            if (!isFree) {
                await this.#chargeOwner(
                    entry.userId,
                    metadataWriteUnits(write),
                );
            }
            this.services.fileSearch.noteChanged(entry.userId, [entry]);
            if (!isDeepStrictEqual(row?.embedded ?? null, stored)) {
                this.#emit('fs.metadata.updated', {
                    entry,
                    actorUserId: null,
                });
            }
            return true;
        }
        return false;
    }

    /** For metadata no request sets. Never throws: it is stored by now. */
    async #chargeOwner(ownerId: number, units: number): Promise<void> {
        const usageType = 'storage:metadata:write';
        try {
            const owner = await this.stores.user.getById(ownerId);
            if (!owner) return;
            void this.services.metering.bufferIncrementUsages(
                makeActor({ user: owner }),
                [
                    {
                        usageType,
                        usageAmount: units,
                        costOverride: STORAGE_OP_COSTS[usageType] * units,
                    },
                ],
            );
        } catch (err) {
            console.warn('[file-metadata] owner not charged', err);
        }
    }

    // -- Copies -----------------------------------------------------------

    /**
     * What `sources` hold before they are copied, for `completeCopies`. Looks
     * only if one of their owners has a library, and never fails the copy.
     */
    async holdForCopies(
        sources: FSEntry[],
    ): Promise<Map<number, FileMetadataRow>> {
        const owners = [...new Set(sources.map((source) => source.userId))];
        try {
            const known = await Promise.all(
                owners.map((owner) =>
                    this.services.fileSearch.hasLibrary(owner),
                ),
            );
            if (!known.includes(true)) return new Map();
            const rows = await this.stores.fileMetadata.getLiveRows(sources);
            return new Map(
                [...rows].filter(
                    (row): row is [number, FileMetadataRow] => row[1] !== null,
                ),
            );
        } catch (err) {
            console.warn('[file-metadata] copy sources not read', err);
            return new Map();
        }
    }

    /**
     * Charges for the metadata of copies that were made. A copy is given its
     * source's as its row is created, which finds none if the source was
     * deleted by then: give those what it `held`.
     */
    async completeCopies(
        held: ReadonlyMap<number, FileMetadataRow>,
        pairs: Array<{ source: FSEntry; copy: FSEntry }>,
    ): Promise<void> {
        const expected = pairs.filter(({ source }) => held.has(source.id));
        if (expected.length === 0) return;
        for (const { source } of expected) {
            recordStorageOps(
                'metadataWrite',
                metadataWriteUnits(held.get(source.id)!),
            );
        }
        const { fileMetadata } = this.stores;
        try {
            const rows = await fileMetadata.getRows(
                expected.map(({ copy }) => copy.id),
                { primary: true },
            );
            await fileMetadata.writeRows(
                expected
                    .filter(({ copy }) => !rows.has(copy.id))
                    .map(
                        ({ source, copy }): MetadataWrite => ({
                            ...held.get(source.id)!,
                            entryId: copy.id,
                            entryUuid: copy.uuid,
                            revision: null,
                        }),
                    ),
            );
        } catch (err) {
            console.warn('[file-metadata] copies not completed', err);
        }
    }

    // -- Scanning files already there -------------------------------------

    /** Queue reading the embedded metadata of the files below `folder`. */
    async queueScan(
        folder: FSEntry,
        { isFree = false }: { isFree?: boolean } = {},
    ): Promise<void> {
        const { backgroundTasks, fileSearch } = this.services;
        if (!backgroundTasks.isRegistered(FILE_METADATA_SCAN_TASK)) {
            throw new HttpError(404, 'Not found', {
                legacyCode: 'not_enabled',
            });
        }
        await fileSearch.ensureLibrary(folder.userId);
        const payload: FileMetadataScanPayload = {
            rootUid: folder.uuid,
            isFree,
        };
        // One that was put off goes on now: its owner is on the list here.
        await backgroundTasks.invoke(
            FILE_METADATA_SCAN_TASK,
            folder.uuid,
            payload,
            { wake: true },
        );
    }

    /**
     * Queue it for everything the user has, where this process can. Free, as
     * somebody else's search can be what sets it off.
     */
    async scanHome(userId: number): Promise<void> {
        const { backgroundTasks } = this.services;
        if (!backgroundTasks.isRegistered(FILE_METADATA_SCAN_TASK)) return;
        const home = await this.stores.fsEntry.getRootEntryForUser(userId);
        if (home) await this.queueScan(home, { isFree: true });
    }

    /**
     * Queue reading those of `files` whose bytes aren't the ones their embedded
     * metadata came from, where this process can. Free, like `scanHome`.
     */
    async scanUnread(files: ScannableFile[]): Promise<void> {
        const { backgroundTasks } = this.services;
        if (!backgroundTasks.isRegistered(FILE_METADATA_SCAN_TASK)) return;
        await runWithConcurrencyLimit(
            files,
            UNREAD_CONCURRENCY,
            async (file) => {
                if (!(await this.isUnread(file))) return;
                const payload: FileMetadataScanPayload = {
                    rootUid: file.uuid,
                    isFree: true,
                };
                await backgroundTasks.invoke(
                    FILE_METADATA_SCAN_TASK,
                    file.uuid,
                    payload,
                );
            },
        );
    }

    /**
     * Whether the file is still to be read for what it says now. Not once its
     * object is gone, as there is nothing left to read.
     */
    async isUnread(file: ScannableFile): Promise<boolean> {
        const { uuid, name, bucket, bucketRegion, contentKey } = file;
        if (!bucket) return false;
        if (contentKey === null) return SCANNED_FILE_NAME.test(name);
        const { s3Object } = this.stores;
        try {
            const live = await s3Object.headObjectETag(
                s3Object.resolveBucket(bucket),
                uuid,
                s3Object.resolveRegion(bucketRegion),
            );
            return live !== null && bareETag(live) !== contentKey;
        } catch {
            // The scan tries again, and gives up on one it can't read.
            return true;
        }
    }

    #emit<T extends EventKey>(name: T, data: EventMap[T]): void {
        try {
            this.clients.event.emit(name, data, {});
        } catch {
            // ignore — non-critical.
        }
    }
}
