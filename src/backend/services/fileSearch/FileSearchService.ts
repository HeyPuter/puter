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

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { LineageNode } from '../../stores/fileMetadata/types.js';
import type { IndexComparison } from '../../stores/fileSearch/FileSearchStore.js';
import type { SearchDoc } from '../../stores/fileSearch/types.js';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
import {
    runWithConcurrencyLimit,
    settleWithin,
} from '../../util/concurrency.js';
import {
    isMissingParentViolation,
    isUniqueViolation,
} from '../../util/dbError.js';
import { fileLibraryFor, fileLibrarySwitches } from '../../util/fileLibrary.js';
import { isPurgedPath } from '../../util/purgeRoot.js';
import { effectiveMetadata } from '../fileMetadata/effectiveMetadata.js';
import {
    postponeRun,
    type PostponedState,
} from '../backgroundTasks/BackgroundTaskService.js';
import type { JobRunContext } from '../jobs/JobScheduler.js';
import { PuterService } from '../types.js';
import { nameKey } from './normalise.js';
import { buildSearchDoc, isCurrentDigest } from './searchDoc.js';

/** Builds an owner's index, and compares it with their files later on. */
const LIBRARY_TASK = 'fileSearch.library';
/** Redoes everything below one folder. */
const SUBTREE_TASK = 'fileSearch.subtree';
/** Such a run starts over when it is interrupted, so it gets time to finish. */
const SUBTREE_RUN_BUDGET_MS = 60 * 60_000;

/** The longest a library created elsewhere can go unnoticed here. */
const NO_LIBRARY_TTL_MS = 30_000;
const LIBRARY_TTL_MS = 10 * 60_000;
const LIBRARY_CACHE_ENTRIES = 50_000;

/** An index not compared with the files for this long is, when searched. */
const CHECK_AFTER_MS = 60 * 60_000;
/** One node asks for an owner's build, or a check, at most this often. */
const CHECK_REQUEST_TTL_MS = 60_000;
/**
 * How long servers from before a restart may still take changes next to this
 * one, unindexed if metadata was off for them.
 */
const RESTART_OVERLAP_MS = 10 * 60_000;
/** An index not checked for this long may miss much, so searches say so. */
const INDEXING_AFTER_MS = 24 * 60 * 60_000;
const LIBRARY_CONCURRENCY = 8;

/** How long changes gather before they are indexed together. */
const FLUSH_DELAY_MS = 50;
const FLUSH_SHUTDOWN_WAIT_MS = 5_000;
/** Past this many waiting changes, their owners get a check instead. */
const MAX_WAITING_CHANGES = 20_000;

/** Runs asked for within one of these share a task. */
const SHARED_TASK_MS = 60_000;
/** It waits this much longer, as the clocks of two servers differ a little. */
const SHARED_TASK_MARGIN_MS = 5_000;

/** Entries read and written together. */
const REINDEX_BATCH = 200;
/** A batch that fails is tried this often before its owners get a check. */
const REINDEX_TRIES = 3;
const REINDEX_RETRY_MS = 1_000;
/** Passes over entries that keep changing while they are indexed. */
const REINDEX_PASSES = 5;
const COMPARE_PAGE = 1000;
/** A check saves how far it got after this many pages, or this long. */
const SAVE_STATE_EVERY_PAGES = 10;
const SAVE_STATE_EVERY_MS = 30_000;

/** How long whatever reads new photos gets before a check looks at them. */
const READ_NEW_FILES_MS = 5 * 60_000;

interface LibraryTaskState extends PostponedState {
    startedAt?: number;
    /** The last entry compared with the index, then the last one in it. */
    afterId?: number;
    afterIndexedId?: number;
}

/**
 * The task for a run of `name` that everyone asking within a minute shares. It
 * starts once that minute is over, so it never is one already going, which may
 * have passed the change.
 */
const sharedTask = (name: string): { subject: string; delayMs: number } => ({
    subject: `${name}.${Math.floor(Date.now() / SHARED_TASK_MS)}`,
    delayMs: SHARED_TASK_MS + SHARED_TASK_MARGIN_MS,
});

/**
 * Keeps the search index of each owner with a library in step with their files.
 * A library is created once its owner uses metadata or filtered search, or when
 * someone they shared a file or folder with by name does with it. Everyone
 * else's writes cost nothing here.
 */
export class FileSearchService extends PuterService {
    /** Overridable so tests can cross a page boundary. */
    static COMPARE_PAGE = COMPARE_PAGE;

    readonly #withLibrary = new BoundedTtlMap<number, true>({
        maxEntries: LIBRARY_CACHE_ENTRIES,
        ttlMs: LIBRARY_TTL_MS,
    });
    readonly #lookups = new BoundedTtlMap<number, Promise<boolean>>({
        maxEntries: LIBRARY_CACHE_ENTRIES,
        ttlMs: NO_LIBRARY_TTL_MS,
    });
    /** Whether each index was built when a check of it was last asked for. */
    readonly #checkRequests = new BoundedTtlMap<number, boolean>({
        maxEntries: LIBRARY_CACHE_ENTRIES,
        ttlMs: CHECK_REQUEST_TTL_MS,
    });
    /** Folders this process has just queued a run for. */
    readonly #queuedFolders = new BoundedTtlMap<string, true>({
        maxEntries: LIBRARY_CACHE_ENTRIES,
        ttlMs: SHARED_TASK_MS,
    });
    /**
     * Entries waiting to be reindexed, with the owner to check if they can't
     * be.
     */
    #changed = new Map<number, number>();
    #flushing: Promise<void> | null = null;
    #startedAt = 0;
    #stopping = new AbortController();

    override onServerStart(): void {
        if (!fileLibrarySwitches(this.config).metadata) return;
        this.#startedAt = Date.now();
        this.clients.event.on(
            'outer.pubsub.fileSearch.libraryCreated',
            (_key, data, meta) => {
                // Our own emit was applied before it went out.
                if (meta?.from_outside) this.#markLibrary(data.ownerUserId);
            },
        );
        this.services.backgroundTasks.register(LIBRARY_TASK, {
            run: (payload, task) =>
                this.#checkLibrary(
                    (payload as { userId: number }).userId,
                    task,
                ),
        });
        this.services.backgroundTasks.register(SUBTREE_TASK, {
            runBudgetMs: SUBTREE_RUN_BUDGET_MS,
            run: (payload, task) =>
                this.#reindexSubtree(
                    (payload as { rootUid: string }).rootUid,
                    task,
                ),
        });
    }

    override onServerPrepareShutdown(): void {
        this.#stopping.abort();
    }

    /** What is still waiting is written now; a check finds whatever isn't. */
    override async onServerShutdown(): Promise<void> {
        if (this.#flushing) {
            await settleWithin(this.#flushing, FLUSH_SHUTDOWN_WAIT_MS);
        }
    }

    // -- Libraries --------------------------------------------------------

    #isOnFor(ownerId: number): boolean {
        return fileLibraryFor(this.config, ownerId).metadata;
    }

    /** Whether the owner's files are indexed. Cached for a short while. */
    async hasLibrary(ownerId: number): Promise<boolean> {
        return this.#isOnFor(ownerId) && this.wasGivenLibrary(ownerId);
    }

    /**
     * Whether the owner ever got a library, metadata being on for them now or
     * not. For deleting what was kept along with it; cached the same way.
     */
    async wasGivenLibrary(ownerId: number): Promise<boolean> {
        if (this.#withLibrary.has(ownerId)) return true;
        const known = this.#lookups.get(ownerId);
        if (known) return known;
        const lookup = (async () => {
            const found = await this.stores.fileSearch.getLibraries([ownerId]);
            if (!found.has(ownerId)) return this.#withLibrary.has(ownerId);
            this.#markLibrary(ownerId);
            return true;
        })();
        this.#lookups.set(ownerId, lookup);
        try {
            return await lookup;
        } catch (err) {
            this.#lookups.delete(ownerId);
            throw err;
        }
    }

    /** Give the owner a library if they have none yet, and start building it. */
    async ensureLibrary(ownerId: number): Promise<void> {
        if (!this.#isOnFor(ownerId) || (await this.hasLibrary(ownerId))) {
            return;
        }
        await this.#createLibrary(ownerId);
    }

    async #createLibrary(ownerId: number): Promise<void> {
        const created = await this.stores.fileSearch.createLibrary(ownerId);
        this.#markLibrary(ownerId);
        if (!created) return;
        this.#checkRequests.set(ownerId, false);
        try {
            this.clients.event.emit(
                'outer.pubsub.fileSearch.libraryCreated',
                { ownerUserId: ownerId },
                {},
            );
        } catch {
            // Other nodes find out once their cached answer expires.
        }
        await this.#queueCheck(ownerId);
    }

    /**
     * Get the owners' indexes ready to be searched: create the missing ones,
     * and queue a check of those that may have missed changes. `indexing` while
     * any is still being built, or wasn't checked for long.
     */
    async prepareSearch(ownerIds: number[]): Promise<{ indexing: boolean }> {
        const owners = [...new Set(ownerIds)].filter((owner) =>
            this.#isOnFor(owner),
        );
        const libraries = await this.stores.fileSearch.getLibraries(owners);
        await runWithConcurrencyLimit(
            owners.filter(
                (owner) =>
                    !libraries.has(owner) && !this.#withLibrary.has(owner),
            ),
            LIBRARY_CONCURRENCY,
            (owner) => this.#createLibrary(owner),
        );
        const now = Date.now();
        const dueBefore = this.#dueBefore(now);
        let indexing = false;
        const due: number[] = [];
        for (const owner of owners) {
            const checkedAt = libraries.get(owner)?.checkedAt ?? null;
            const isBuilt = checkedAt !== null;
            const checked = checkedAt ?? 0;
            if (checked < now - INDEXING_AFTER_MS) indexing = true;
            if (
                checked < dueBefore &&
                this.#checkRequests.get(owner) !== isBuilt
            ) {
                this.#checkRequests.set(owner, isBuilt);
                due.push(owner);
            }
        }
        await runWithConcurrencyLimit(due, LIBRARY_CONCURRENCY, (owner) =>
            this.#queueCheck(owner),
        );
        return { indexing };
    }

    /**
     * An index last checked before this is due: after a while, and after a
     * restart, which can turn metadata on for an owner and lose the changes
     * that were waiting. Twice then, as servers don't all restart at once.
     */
    #dueBefore(now: number): number {
        const overlapEnd = this.#startedAt + RESTART_OVERLAP_MS;
        return Math.max(
            now - CHECK_AFTER_MS,
            now < overlapEnd ? this.#startedAt : overlapEnd,
        );
    }

    #markLibrary(ownerId: number): void {
        this.#withLibrary.set(ownerId, true);
        this.#lookups.delete(ownerId);
    }

    /** Never fails the caller: the next search asks again. */
    async #queueCheck(
        ownerId: number,
        { subject = String(ownerId), delayMs = 0 } = {},
    ): Promise<void> {
        try {
            await this.services.backgroundTasks.invoke(
                LIBRARY_TASK,
                subject,
                { userId: ownerId },
                // One waiting for a server where the owner is on the list has it.
                { delayMs, wake: true },
            );
        } catch (err) {
            console.warn('[file-search] could not queue a library check', err);
        }
    }

    // -- Changes ----------------------------------------------------------

    /**
     * Entries whose own row or metadata changed, `ownerId` being who they
     * belonged to before. Returns at once; they are indexed shortly after,
     * together with whatever else changes meanwhile.
     */
    noteChanged(ownerId: number, entries: FSEntry[]): void {
        if (entries.length === 0) return;
        void this.#noteChanged(ownerId, entries);
    }

    async #noteChanged(ownerId: number, entries: FSEntry[]): Promise<void> {
        try {
            if (!(await this.#anyLibrary(ownerId, entries))) return;
            this.#indexSoon(entries);
        } catch (err) {
            console.warn('[file-search] change not indexed', err);
        }
    }

    /**
     * `entry` was renamed or moved, `formerOwnerId` being who it belonged to
     * before. A folder's contents are gone through in the background: their
     * `modified` changed with it, and maybe their owner or being in Trash.
     */
    noteMoved(entry: FSEntry, formerOwnerId = entry.userId): void {
        if (!entry.isDir) {
            this.noteChanged(formerOwnerId, [entry]);
            return;
        }
        void (async () => {
            try {
                if (!(await this.#anyLibrary(formerOwnerId, [entry]))) return;
                await this.queueSubtree(entry);
            } catch (err) {
                console.warn('[file-search] folder not reindexed', err);
            }
        })();
    }

    /**
     * Redo `root` and everything below it in the background: at once, and for
     * calls that follow soon in a run they share. Each starts after the call,
     * as one already going may have passed the change.
     */
    async queueSubtree({ uuid }: { uuid: string }): Promise<void> {
        const { subject, delayMs } = this.#queuedFolders.has(uuid)
            ? sharedTask(uuid)
            : { subject: `${uuid}.${randomUUID()}`, delayMs: 0 };
        await this.services.backgroundTasks.invoke(
            SUBTREE_TASK,
            subject,
            { rootUid: uuid },
            { delayMs },
        );
        if (delayMs === 0) this.#queuedFolders.set(uuid, true);
    }

    /**
     * Copies just made, all owned by one user. They were given their sources'
     * metadata, which makes that owner a library if they had none.
     */
    noteCopied(pairs: Array<{ source: FSEntry; copy: FSEntry }>): void {
        const [first] = pairs;
        if (!first || !this.#isOnFor(first.copy.userId)) return;
        const { userId } = first.copy;
        const copies = pairs.map((pair) => pair.copy);
        void (async () => {
            try {
                if (
                    !(await this.hasLibrary(userId)) &&
                    (await this.#anyLibrary(
                        userId,
                        pairs.map((pair) => pair.source),
                    )) &&
                    (await this.stores.fileMetadata.holdsAny(
                        copies.map((copy) => copy.id),
                    ))
                ) {
                    await this.ensureLibrary(userId);
                }
            } catch (err) {
                console.warn('[file-search] library not created', err);
            }
            this.noteChanged(userId, copies);
        })();
    }

    /** Whether `ownerId` or anyone owning one of `entries` has a library. */
    async #anyLibrary(ownerId: number, entries: FSEntry[]): Promise<boolean> {
        const owners = new Set([ownerId, ...entries.map((e) => e.userId)]);
        const known = await Promise.all(
            [...owners]
                .filter((owner) => this.#isOnFor(owner))
                .map((owner) => this.wasGivenLibrary(owner)),
        );
        return known.includes(true);
    }

    #indexSoon(entries: Array<{ id: number; userId: number }>): void {
        for (const { id, userId } of entries) this.#changed.set(id, userId);
        this.#flushing ??= this.#flush();
    }

    /** Cut short when shutting down: what is waiting is written then. */
    async #pause(ms: number): Promise<void> {
        try {
            await delay(ms, undefined, {
                signal: this.#stopping.signal,
                ref: false,
            });
        } catch {
            // Aborted.
        }
    }

    async #flush(): Promise<void> {
        await this.#pause(FLUSH_DELAY_MS);
        while (this.#changed.size > 0) {
            if (this.#changed.size > MAX_WAITING_CHANGES) {
                const owners = [...this.#changed.values()];
                this.#changed.clear();
                await this.#checkInstead(owners);
                continue;
            }
            const batch = [...this.#changed].slice(0, REINDEX_BATCH);
            for (const [id] of batch) this.#changed.delete(id);
            try {
                await this.#reindexWithRetries(batch.map(([id]) => id));
            } catch (err) {
                console.warn('[file-search] reindex failed', err);
                await this.#checkInstead(batch.map(([, owner]) => owner));
            }
        }
        this.#flushing = null;
    }

    /** A check reads all an owner has, so a brief failure isn't worth one. */
    async #reindexWithRetries(entryIds: number[]): Promise<void> {
        for (let tries = 1; ; tries++) {
            try {
                await this.reindex(entryIds);
                return;
            } catch (err) {
                if (tries >= REINDEX_TRIES || this.#stopping.signal.aborted) {
                    throw err;
                }
            }
            await this.#pause(REINDEX_RETRY_MS * tries);
        }
    }

    async #checkInstead(owners: number[]): Promise<void> {
        await runWithConcurrencyLimit(
            [...new Set(owners)],
            LIBRARY_CONCURRENCY,
            (owner) => this.#queueCheck(owner, sharedTask(String(owner))),
        );
    }

    // -- Indexing ---------------------------------------------------------

    /**
     * Index entries whose metadata was just written, giving their owners a
     * library first. A failure is logged and they are tried again soon: what
     * was written stands.
     */
    async indexNow(
        entries: Array<{ id: number; userId: number }>,
    ): Promise<void> {
        const owners = [...new Set(entries.map((entry) => entry.userId))];
        try {
            await Promise.all(owners.map((owner) => this.ensureLibrary(owner)));
            await this.reindex(entries.map((entry) => entry.id));
        } catch (err) {
            console.warn('[file-search] reindex failed', err);
            this.#indexSoon(entries);
        }
    }

    /**
     * Bring the index up to date for these entries, and for folders above them
     * that were never indexed. Works from the primary's current rows and
     * finishes only on a pass that finds nothing to write, so whichever of two
     * concurrent runs ends last leaves the right result. Folders whose contents
     * index differently now are queued, unless the caller `coversContents`.
     */
    async reindex(
        entryIds: number[],
        { coversContents = false }: { coversContents?: boolean } = {},
    ): Promise<void> {
        for (let i = 0; i < entryIds.length; i += REINDEX_BATCH) {
            await this.#reindexBatch(
                entryIds.slice(i, i + REINDEX_BATCH),
                coversContents,
            );
        }
    }

    async #reindexBatch(
        entryIds: number[],
        coversContents: boolean,
    ): Promise<void> {
        const queued = new Set<string>();
        const owners = new Set<number>();
        for (let pass = 0; pass < REINDEX_PASSES; pass++) {
            const { docs, touched, removed, carried, affected } =
                await this.#outdated(entryIds);
            if (docs.length + touched.length + removed.length === 0) return;
            for (const owner of affected) owners.add(owner);
            // Before the write, which is what a rerun would notice them by.
            for (const folder of coversContents ? [] : carried) {
                if (queued.has(folder.uuid)) continue;
                await this.queueSubtree(folder);
                queued.add(folder.uuid);
            }
            try {
                await this.stores.fileSearch.touchDocs(touched);
                await this.stores.fileSearch.replaceDocs(docs, removed);
            } catch (err) {
                // An entry was deleted, or indexed by another run, since it
                // was read; the next pass sees.
                if (!isMissingParentViolation(err) && !isUniqueViolation(err)) {
                    throw err;
                }
            }
        }
        console.warn(
            `[file-search] ${entryIds.length} entries kept changing while indexed`,
        );
        await this.#checkInstead([...owners]);
    }

    /**
     * What has to be written for `entryIds` to be indexed as they are now,
     * `touched` being those where only `modified` differs, the folders among
     * them that `carried` their contents out of the owner's index, and the
     * owners whose indexes are `affected`.
     */
    async #outdated(entryIds: number[]): Promise<{
        docs: SearchDoc[];
        touched: number[];
        removed: number[];
        carried: LineageNode[];
        affected: number[];
    }> {
        const { fileMetadata, fileSearch } = this.stores;
        const lineage = await fileMetadata.getLineage(entryIds);
        // By id, so that runs sharing entries lock their rows in one order.
        const nodes = [...lineage.values()].sort((a, b) => a.id - b.id);
        const ids = nodes.map((node) => node.id);
        const [stored, metadata, libraries] = await Promise.all([
            // An entry deleted since took its doc with it.
            fileSearch.getDocs(ids),
            fileMetadata.getRows(ids, { primary: true }),
            fileSearch.getLibraries(
                nodes.map((node) => node.userId),
                { primary: true },
            ),
        ]);
        const asked = new Set(entryIds);
        const docs: SearchDoc[] = [];
        const touched: number[] = [];
        const removed: number[] = [];
        const carried: LineageNode[] = [];
        const affected: number[] = [];
        for (const node of nodes) {
            const before = stored.get(node.id);
            if (before && !asked.has(node.id)) continue;
            const isOn = this.#isOnFor(node.userId);
            // Left as it was for when metadata is on for its owner again.
            if (!isOn && before?.userId === node.userId) continue;
            const parent =
                isOn && libraries.has(node.userId)
                    ? indexedParent(lineage, node)
                    : null;
            if (!parent) {
                if (!before) continue;
                removed.push(node.id);
                affected.push(before.userId);
                if (node.isDir) carried.push(node);
                continue;
            }
            const row = metadata.get(node.id);
            const doc = buildSearchDoc(
                node,
                parent.id,
                row?.revision ?? 0,
                effectiveMetadata(row),
            );
            if (before?.digest === doc.digest) {
                if (before.modified !== doc.modified) {
                    touched.push(node.id);
                    affected.push(node.userId);
                }
                continue;
            }
            docs.push(doc);
            affected.push(node.userId, before?.userId ?? node.userId);
            if (node.isDir && before && before.userId !== node.userId) {
                carried.push(node);
            }
        }
        return { docs, touched, removed, carried, affected };
    }

    async #reindexSubtree(rootUid: string, task: JobRunContext): Promise<void> {
        const root =
            await this.stores.fsEntry.getEntryByUuidFromPrimary(rootUid);
        if (!root) return;
        const isOn = this.#isOnFor(root.userId);
        const state = task.state as PostponedState | null;
        // Off, one run still takes it out of the index of an earlier owner.
        if (isOn || !state?.putOffSince) {
            await this.#reindexTree(root, task.signal);
        }
        if (isOn) return;
        // Without a library, all of it is indexed once there is one.
        const { fileSearch } = this.stores;
        const libraries = await fileSearch.getLibraries([root.userId], {
            primary: true,
        });
        if (!libraries.has(root.userId)) return;
        await this.#putOff(`reindexing ${rootUid}`, state, task);
    }

    async #reindexTree(root: FSEntry, signal: AbortSignal): Promise<void> {
        await this.reindex([root.id], { coversContents: true });
        if (!root.isDir) return;
        await this.services.fs.walkSubtree(
            root,
            async (page) => {
                signal.throwIfAborted();
                await this.reindex(
                    page.map((entry) => entry.id),
                    { coversContents: true },
                );
                return page.filter((entry) => entry.isDir);
            },
            async () => {},
            true,
        );
    }

    /** Servers don't all learn at once that an account was added to the list. */
    async #putOff(
        what: string,
        state: PostponedState | null,
        task: JobRunContext,
    ): Promise<void> {
        await postponeRun(
            task,
            state ?? {},
            `[file-search] ${what}`,
            'not on for its owner here',
        );
    }

    /**
     * Compare everything the owner has with their index and redo what differs.
     * The first run is the build. Resumes where an interrupted run stopped.
     */
    async #checkLibrary(userId: number, task: JobRunContext): Promise<void> {
        const { signal } = task;
        const state = task.state as LibraryTaskState | null;
        const { fileSearch } = this.stores;
        const library = (
            await fileSearch.getLibraries([userId], { primary: true })
        ).get(userId);
        // The account is gone.
        if (!library) return;
        if (!this.#isOnFor(userId)) {
            await this.#putOff(`check of ${userId}`, state, task);
            return;
        }
        this.#markLibrary(userId);
        const progress = {
            startedAt: state?.startedAt ?? Date.now(),
            afterId: state?.afterId ?? 0,
            afterIndexedId: state?.afterIndexedId ?? 0,
        };
        // Each change is looked at by one check only, so that a photo which
        // can't be read isn't asked for again.
        const { checkedAt } = library;
        const mayBeUnread = ({ modified }: IndexComparison) =>
            checkedAt !== null &&
            modified * 1000 >= checkedAt - READ_NEW_FILES_MS &&
            modified * 1000 < progress.startedAt - READ_NEW_FILES_MS;
        const limit = FileSearchService.COMPARE_PAGE;
        let savedAt = Date.now();
        /** Goes through pages by id, from where an earlier run got to. */
        const eachPage = async <T extends { entryId: number }>(
            reached: 'afterId' | 'afterIndexedId',
            readPage: (afterId: number) => Promise<T[]>,
            handle: (page: T[]) => Promise<void>,
        ): Promise<void> => {
            for (let pages = 1; ; pages++) {
                signal.throwIfAborted();
                const page = await readPage(progress[reached]);
                await handle(page);
                progress[reached] = page.at(-1)?.entryId ?? progress[reached];
                if (page.length < limit) return;
                if (
                    pages % SAVE_STATE_EVERY_PAGES === 0 ||
                    Date.now() - savedAt >= SAVE_STATE_EVERY_MS
                ) {
                    await task.saveState(progress);
                    savedAt = Date.now();
                }
            }
        };
        const compare = async (page: IndexComparison[]): Promise<void> => {
            const outdated = page.filter((entry) => differs(entry, userId));
            // Searches go by path, so a row older than that column needs one,
            // even if a folder's own run indexed it already.
            await this.stores.fsEntry.fillMissingPaths(
                page
                    .filter((entry) => entry.lacksPath)
                    .map((entry) => entry.uuid),
            );
            await this.reindex(outdated.map((entry) => entry.entryId));
            await this.services.fileMetadata.scanUnread(
                page.filter(mayBeUnread),
            );
        };
        await eachPage(
            'afterId',
            (afterId) => fileSearch.compareOwned(userId, { afterId, limit }),
            compare,
        );
        // Then what the index holds that isn't the owner's any more.
        await eachPage(
            'afterIndexedId',
            (afterId) => fileSearch.listIndexed(userId, { afterId, limit }),
            (page) =>
                this.reindex(
                    page
                        .filter((entry) => entry.isDisowned)
                        .map((entry) => entry.entryId),
                ),
        );
        if (checkedAt === null) {
            await this.services.fileMetadata.scanHome(userId);
        }
        await fileSearch.markLibraryChecked(userId, progress.startedAt);
    }
}

/** The folders above `parentUid` and that folder, nearest first. */
const foldersFrom = (
    lineage: ReadonlyMap<string, LineageNode>,
    parentUid: string | null,
): LineageNode[] => {
    const folders = new Set<LineageNode>();
    for (let uid = parentUid; uid !== null; ) {
        const node = lineage.get(uid);
        // A repeat means the parents loop.
        if (!node || folders.has(node)) break;
        folders.add(node);
        uid = node.parentUid;
    }
    return [...folders];
};

/**
 * The folder holding `node` if it belongs in the index: not a home, not at or
 * under a Trash or a purge root, and not cut off from its home.
 */
const indexedParent = (
    lineage: ReadonlyMap<string, LineageNode>,
    node: LineageNode,
): LineageNode | null => {
    const folders = foldersFrom(lineage, node.parentUid);
    const home = folders.at(-1);
    if (!home || home.parentUid !== null) return null;
    if (isPurgedPath(`/${home.name}`)) return null;
    const topLevel = folders.at(-2) ?? node;
    if (topLevel.isDir && topLevel.name === 'Trash') return null;
    return folders[0]!;
};

/** Whether the index holds something else than the entry's current row. */
const differs = (entry: IndexComparison, userId: number): boolean => {
    // Homes and purge roots are never indexed.
    if (entry.parentId === null) return entry.doc !== null;
    const { doc } = entry;
    if (!doc) return !entry.isTrashed;
    return (
        !isCurrentDigest(doc.digest) ||
        doc.userId !== userId ||
        doc.parentId !== entry.parentId ||
        doc.modified !== entry.modified ||
        doc.size !== (entry.isDir ? 0 : entry.size) ||
        doc.revision !== entry.revision ||
        doc.nameKey !== nameKey(entry.name)
    );
};
