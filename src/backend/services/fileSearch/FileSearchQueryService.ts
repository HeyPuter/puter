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
import { ReadUnansweredError } from '../../clients/database/DatabaseClient.js';
import { isAccountContext, type Actor } from '../../core/actor.js';
import { HttpError } from '../../core/http/HttpError.js';
import type { MetadataValue } from '../../stores/fileMetadata/types.js';
import {
    FileSearchQueryStore,
    type SearchCondition,
    type SearchFieldUse,
    type SearchFieldValue,
    type SearchPosition,
    type SearchScope,
    type SearchValueStart,
} from '../../stores/fileSearch/FileSearchQueryStore.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { puterStores } from '../../stores/index.js';
import type { IExtensionStoreInstances } from '../../stores/types.js';
import type { LayerInstances } from '../../types.js';
import { runWithConcurrencyLimit } from '../../util/concurrency.js';
import { fileLibraryFor } from '../../util/fileLibrary.js';
import { isTrashedPath } from '../../util/hostedAppBacking.js';
import { openCursor, sealCursor } from '../../util/pagination.js';
import { learnShareRoots } from '../fs/sharePathMask.js';
import type { puterServices } from '../index.js';
import { PuterService } from '../types.js';
import { fieldKeyStart, matchesInside, termStart } from './normalise.js';
import {
    fieldsToOffer,
    fieldType,
    isFixedType,
    type SearchFieldType,
    useOfValues,
} from './searchFields.js';
import {
    type FileSearchCountsRequest,
    type FileSearchQuery,
    type FileSearchRequest,
    isFileProperty,
    MAX_COUNTED_FIELDS,
} from './searchRequest.js';

/** Shared items one search without a `path` looks in, over all senders. */
const MAX_SHARED_ROOTS = 100;
const SHARE_PAGE = 200;
const MAX_SHARE_PAGES = 5;
const ACCESS_CONCURRENCY = 8;
const VALUES_CONCURRENCY = 2;

interface ShareRow {
    fsentry_id: unknown;
    issuer_user_id: unknown;
    holder_group_id: unknown;
}

export interface FileSearchResult {
    entries: FSEntry[];
    cursor?: string;
    /** Missing though asked for when counting took too long. */
    total?: number;
    /** Some owner's files are still being indexed. */
    indexing: boolean;
    /** More is shared with the account than one search looks in. */
    sharesOmitted: boolean;
    /** Metadata by entry uuid, when it was asked for. */
    metadata?: Map<string, Record<string, MetadataValue>>;
}

export interface FileSearchField {
    name: string;
    type: SearchFieldType;
    /** The most common ones first. Numbers and dates come without. */
    values?: Array<{ value: string; count: number }>;
}

export interface FileSearchCounts {
    /** Missing when counting took too long, or a prefix was asked for. */
    total?: number;
    /** Less any that took too long to count. */
    fields: FileSearchField[];
    /** Some owner's files are still being indexed. */
    indexing: boolean;
    /** More is shared with the account than one search looks in. */
    sharesOmitted: boolean;
}

/** A count, or undefined when it ran out of time. */
const unlessTooSlow = async <T>(
    counted: Promise<T>,
): Promise<T | undefined> => {
    try {
        return await counted;
    } catch (err) {
        if (err instanceof ReadUnansweredError) return undefined;
        throw err;
    }
};

/** Numbers and dates are filtered by range, so their values aren't counted. */
const hasValues = (type: SearchFieldType): boolean =>
    type !== 'number' && type !== 'date';

const isUnder = (path: string, folder: string): boolean =>
    path.startsWith(`${folder}/`);

/** Those of `entries` that aren't inside one of `roots`. */
const outside = (entries: FSEntry[], roots: FSEntry[]): FSEntry[] => {
    const folders = new Set(
        roots.filter((root) => root.isDir).map((root) => root.path),
    );
    const isInside = (path: string): boolean => {
        const end = path.lastIndexOf('/');
        if (end <= 0) return false;
        const parent = path.slice(0, end);
        return folders.has(parent) || isInside(parent);
    };
    return entries.filter((entry) => !isInside(entry.path));
};

/**
 * Searches the file index. What the actor may read is settled against the live
 * permissions first, and items, totals and other counts all come from that.
 */
export class FileSearchQueryService extends PuterService {
    declare protected stores: LayerInstances<typeof puterStores> &
        IExtensionStoreInstances;
    declare protected services: LayerInstances<typeof puterServices>;

    /**
     * Search below `folder`, which the caller has checked the actor can read;
     * or without one, everything of the account's own and shared with it. An
     * app or a scoped token has to name a folder, and otherwise finds nothing.
     */
    async search(
        actor: Actor,
        request: FileSearchRequest,
        folder?: FSEntry,
    ): Promise<FileSearchResult> {
        const pin = this.#pin(actor, request, folder);
        const after = this.#openCursor(request, pin);

        const { scopes, searched, indexing, sharesOmitted } =
            await this.#prepare(actor, request, folder);
        const conditions = this.#conditions(request);
        const [page, total] = await Promise.all([
            searched.length > 0
                ? this.stores.fileSearchQuery.page(searched, conditions, {
                      sortBy: request.sortBy,
                      sortOrder: request.sortOrder,
                      limit: request.limit,
                      after,
                  })
                : { rows: [], next: undefined },
            request.includeTotal
                ? unlessTooSlow(
                      this.stores.fileSearchQuery.count(searched, conditions),
                  )
                : undefined,
        ]);

        const found = await this.#hydrate(
            page.rows.map((row) => row.id),
            scopes,
        );
        const metadata = request.customMetadata
            ? await this.services.fileMetadata.getValuesForPage(found)
            : undefined;
        const entries = found.slice(0, metadata?.count);
        // A page that ends early goes on after the last file it has.
        const next =
            entries.length < found.length
                ? page.rows.find((row) => row.id === entries.at(-1)!.id)
                : page.next;
        const cursor = next
            ? sealCursor(
                  { value: next.value, id: next.id, pin },
                  this.config.jwt_secret_v2,
              )
            : undefined;
        return {
            entries,
            indexing,
            sharesOmitted,
            ...(cursor ? { cursor } : {}),
            ...(total !== undefined ? { total } : {}),
            ...(metadata ? { metadata: metadata.values } : {}),
        };
    }

    /**
     * How many files the same search finds, and which values they have. All of
     * it shares one time limit, and what doesn't make it is left out.
     */
    async counts(
        actor: Actor,
        request: FileSearchCountsRequest,
        folder?: FSEntry,
    ): Promise<FileSearchCounts> {
        const { searched, indexing, sharesOmitted } = await this.#prepare(
            actor,
            request,
            folder,
        );
        const { fileSearchQuery } = this.stores;
        const deadline = fileSearchQuery.countDeadline();
        const starting = await this.#countStarting(searched, request, deadline);
        if (starting) return { fields: starting, indexing, sharesOmitted };
        const counting = unlessTooSlow(
            fileSearchQuery.count(
                searched,
                this.#conditions(request),
                deadline,
            ),
        );
        const [total, fields] = await Promise.all([
            counting,
            this.#countFields(searched, request, counting, deadline),
        ]);
        return {
            ...(total !== undefined ? { total } : {}),
            fields,
            indexing,
            sharesOmitted,
        };
    }

    // -- Fields and values ------------------------------------------------

    async #countFields(
        scopes: SearchScope[],
        request: FileSearchCountsRequest,
        counting: Promise<number | undefined>,
        deadline: number,
    ): Promise<FileSearchField[]> {
        if (request.fields?.length === 0) return [];
        const { fileSearchQuery } = this.stores;
        const conditions = this.#conditions(request);
        const uses = await unlessTooSlow(
            fileSearchQuery.fieldsInUse(scopes, conditions, deadline),
        );
        if (!uses) return [];

        // A field filtered by stays on offer, whatever else is in use.
        const filtered = request.filters
            .map((filter) => filter.field)
            .filter((field) => !isFileProperty(field));
        // Few matches say little of a field: ask everything searched as well.
        // The first field is `kind`, which every file has.
        const isFew =
            conditions.length > 0 &&
            (uses[0]?.files ?? 0) < FileSearchQueryStore.limits.fieldSample;
        const everywhere =
            !request.fields && isFew && uses.length + filtered.length > 0
                ? await unlessTooSlow(
                      fileSearchQuery.fieldsInUse(scopes, [], deadline),
                  )
                : undefined;
        const wanted = (
            request.fields ?? [
                ...new Set([
                    ...filtered,
                    ...fieldsToOffer(uses, everywhere ?? uses),
                ]),
            ]
        ).slice(0, MAX_COUNTED_FIELDS);
        const own = await this.#usesOfPicked(scopes, request, wanted, deadline);
        const names = wanted.filter((name) => own.get(name) !== null);
        const typeOf = (name: string, values: SearchFieldValue[] = []) =>
            fieldType(
                name,
                own.get(name) ??
                    [...uses, ...(everywhere ?? [])].find(
                        (use) => use.field === name,
                    ) ??
                    useOfValues(name, values),
            );
        const listed = names.filter((name) => hasValues(typeOf(name)));
        const values = await this.#countValues(scopes, request, listed, {
            deadline,
            atLeast: await counting,
        });
        return names.flatMap((name): FileSearchField[] => {
            const counted = values.get(name);
            if (!counted && listed.includes(name)) return [];
            const type = typeOf(name, counted);
            if (!counted || !hasValues(type)) return [{ name, type }];
            return [
                {
                    name,
                    type,
                    values: counted.map(({ label, count }) => ({
                        value: label,
                        count,
                    })),
                },
            ];
        });
    }

    /**
     * What the picked fields among `names` hold in the files their values are
     * counted over, which are more than those that match. Null for one that
     * took too long.
     */
    async #usesOfPicked(
        scopes: SearchScope[],
        request: FileSearchCountsRequest,
        names: string[],
        deadline: number,
    ): Promise<Map<string, SearchFieldUse | null | undefined>> {
        const picked = names.filter(
            (name) =>
                !isFixedType(name) &&
                request.filters.some(
                    ({ field, pick }) => pick && field === name,
                ),
        );
        const uses = await runWithConcurrencyLimit(
            picked,
            VALUES_CONCURRENCY,
            async (name) => {
                const found = await unlessTooSlow(
                    this.stores.fileSearchQuery.fieldsInUse(
                        scopes,
                        this.#conditions(request, name),
                        deadline,
                        name,
                    ),
                );
                return found ? found[0] : null;
            },
        );
        return new Map(picked.map((name, i) => [name, uses[i]]));
    }

    /** By field, less any that took too long. */
    async #countValues(
        scopes: SearchScope[],
        request: FileSearchCountsRequest,
        fields: string[],
        options: { deadline: number; atLeast?: number },
    ): Promise<Map<string, SearchFieldValue[]>> {
        const picked = request.filters
            .filter((filter) => filter.pick)
            .map((filter) => filter.field);
        // Fields with no picks of their own count the same matches.
        const alike = fields.filter((field) => !picked.includes(field));
        const groups = [
            ...(alike.length > 0 ? [alike] : []),
            ...fields
                .filter((field) => picked.includes(field))
                .map((field) => [field]),
        ];
        const counted = await runWithConcurrencyLimit(
            groups,
            VALUES_CONCURRENCY,
            (group) =>
                unlessTooSlow(
                    this.stores.fileSearchQuery.fieldValues(
                        scopes,
                        this.#conditions(
                            request,
                            group === alike ? undefined : group[0],
                        ),
                        group,
                        // Leaving out a pick only finds more.
                        options,
                    ),
                ),
        );
        return new Map(counted.flatMap((group) => [...(group ?? [])]));
    }

    // -- Fields and values by how they start ------------------------------

    /** What a prefix asks for, or undefined when there is none. */
    async #countStarting(
        scopes: SearchScope[],
        request: FileSearchCountsRequest,
        deadline: number,
    ): Promise<FileSearchField[] | undefined> {
        const { fields = [], fieldPrefix, valuePrefix } = request;
        if (fieldPrefix !== undefined) {
            const start = fieldKeyStart(fieldPrefix);
            // Text without a letter or a digit is no part of a name.
            if (start === '' && fieldPrefix.trim() !== '') return [];
            const uses = await unlessTooSlow(
                this.stores.fileSearchQuery.fieldsStartingWith(
                    scopes,
                    this.#conditions(request),
                    start,
                    deadline,
                ),
            );
            return (uses ?? []).map((use) => ({
                name: use.field,
                type: fieldType(use.field, use),
            }));
        }
        if (valuePrefix === undefined) return undefined;
        const start = termStart(valuePrefix);
        const counted = await runWithConcurrencyLimit(
            fields,
            VALUES_CONCURRENCY,
            (name) =>
                unlessTooSlow(
                    this.#valuesStartingWith(
                        scopes,
                        this.#conditions(request, name),
                        name,
                        start,
                        deadline,
                    ),
                ),
        );
        return counted.filter((field) => field !== undefined);
    }

    async #valuesStartingWith(
        scopes: SearchScope[],
        conditions: SearchCondition[],
        name: string,
        start: SearchValueStart,
        deadline: number,
    ): Promise<FileSearchField> {
        const { fileSearchQuery } = this.stores;
        const isKnown = isFixedType(name);
        if (isKnown && !hasValues(fieldType(name)))
            return { name, type: fieldType(name) };
        const [uses, values] = await Promise.all([
            isKnown
                ? undefined
                : fileSearchQuery.usesOf(scopes, conditions, [name], deadline),
            fileSearchQuery.valuesStartingWith(
                scopes,
                conditions,
                name,
                start,
                deadline,
            ),
        ]);
        const type = fieldType(name, uses?.get(name));
        if (!hasValues(type)) return { name, type };
        return {
            name,
            type,
            values: values.map(({ label, count }) => ({ value: label, count })),
        };
    }

    // -- What is asked ----------------------------------------------------

    /**
     * Where the actor may look, and where the search does: nowhere when no file
     * can match.
     */
    async #prepare(
        actor: Actor,
        { matchesNothing }: FileSearchQuery,
        folder?: FSEntry,
    ): Promise<{
        scopes: SearchScope[];
        searched: SearchScope[];
        indexing: boolean;
        sharesOmitted: boolean;
    }> {
        const { scopes, sharesOmitted } = await this.#scopesFor(actor, folder);
        const { indexing } =
            scopes.length > 0
                ? await this.services.fileSearch.prepareSearch(
                      scopes.map((scope) => scope.ownerId),
                  )
                : { indexing: false };
        return {
            scopes,
            searched: matchesNothing ? [] : scopes,
            indexing,
            sharesOmitted,
        };
    }

    /** `without`: the field whose own picks don't count. */
    #conditions(
        { words, filters }: FileSearchQuery,
        without?: string,
    ): SearchCondition[] {
        return [
            ...words.map(
                (word) =>
                    ({
                        type: 'word',
                        word,
                        inside: matchesInside(word),
                    }) as const,
            ),
            ...filters
                .filter((filter) => !filter.pick || filter.field !== without)
                .flatMap((filter) => filter.conditions),
        ];
    }

    // -- Cursors ----------------------------------------------------------

    /**
     * What a cursor only continues: this search, in this place, by this account
     * and app. How much is returned of each result may change on the way.
     */
    #pin(actor: Actor, request: FileSearchRequest, folder?: FSEntry): string {
        const { words, matchesNothing, sortBy, sortOrder } = request;
        const filters = [...request.filters].sort((a, b) =>
            a.field < b.field ? -1 : 1,
        );
        return createHash('sha256')
            .update(
                JSON.stringify([
                    actor.user?.id ?? null,
                    actor.effectiveApp?.uid ?? null,
                    folder?.uuid ?? null,
                    words,
                    matchesNothing,
                    filters,
                    sortBy,
                    sortOrder,
                ]),
            )
            .digest('base64url');
    }

    #openCursor(
        request: FileSearchRequest,
        pin: string,
    ): SearchPosition | undefined {
        const opened = openCursor(request.cursor, this.config.jwt_secret_v2);
        if (!opened) return undefined;
        const { value, id } = opened;
        if (
            opened.pin !== pin ||
            typeof value !==
                (request.sortBy === 'name' ? 'string' : 'number') ||
            !Number.isSafeInteger(id)
        )
            throw new HttpError(400, 'This cursor is from another search', {
                legacyCode: 'bad_request',
            });
        return { value: value as string | number, id: id as number };
    }

    // -- Scopes -----------------------------------------------------------

    async #scopesFor(
        actor: Actor,
        folder?: FSEntry,
    ): Promise<{ scopes: SearchScope[]; sharesOmitted: boolean }> {
        if (!folder && isAccountContext(actor))
            return this.#accountScopes(actor);
        return {
            scopes: folder ? await this.#folderScope(actor, folder) : [],
            sharesOmitted: false,
        };
    }

    async #folderScope(actor: Actor, folder: FSEntry): Promise<SearchScope[]> {
        if (isTrashedPath(folder.path)) return [];
        if (!(await this.#isIndexedFor(actor, folder))) return [];
        const home = `/${folder.path.split('/')[1]}`;
        const app = actor.effectiveApp;
        let path = folder.path;
        // An app that can read a whole home still finds no other app's data.
        if (app && path === `${home}/AppData`) path = `${path}/${app.uid}`;
        return [
            {
                ownerId: folder.userId,
                folders: [path],
                entryIds: [],
                excluded:
                    path === home
                        ? await this.#hiddenIn(home, Boolean(app))
                        : [],
                wholeHome: path === home,
                checkLive:
                    !isAccountContext(actor) || actor.user.id !== folder.userId,
            },
        ];
    }

    /**
     * Whether `folder` is indexed or may be now: for its owner, and for whoever
     * they shared it with by name. Opening it to everyone has nobody's files
     * indexed.
     */
    async #isIndexedFor(actor: Actor, folder: FSEntry): Promise<boolean> {
        return (
            folder.userId === actor.user.id ||
            (await this.services.fileSearch.hasLibrary(folder.userId)) ||
            (await this.#isSharedByName(actor, folder))
        );
    }

    /** Whether the account can read `entry` other than as anyone could. */
    async #isSharedByName(actor: Actor, entry: FSEntry): Promise<boolean> {
        return this.services.acl.check(
            { user: actor.user, effectiveApp: null },
            this.services.acl.fsDescriptor(entry.path),
            'read',
            { publicFolders: false, anyoneLinks: false },
        );
    }

    /** The account's own files, and what others have shared with it. */
    async #accountScopes(
        actor: Actor,
    ): Promise<{ scopes: SearchScope[]; sharesOmitted: boolean }> {
        const home = `/${actor.user.username}`;
        const [excluded, { roots: shared, omitted }] = await Promise.all([
            this.#hiddenIn(home, true),
            this.#sharedRoots(actor),
        ]);
        await learnShareRoots(shared, actor);

        const byOwner = new Map<number, FSEntry[]>();
        for (const root of shared) {
            const roots = byOwner.get(root.userId);
            if (roots) roots.push(root);
            else byOwner.set(root.userId, [root]);
        }
        const others = await runWithConcurrencyLimit(
            [...byOwner],
            ACCESS_CONCURRENCY,
            async ([ownerId, roots]): Promise<SearchScope> => {
                const folders = roots
                    .filter((root) => root.isDir)
                    .map((root) => root.path);
                const homes = folders.filter(
                    (path) => path.lastIndexOf('/') === 0,
                );
                return {
                    ownerId,
                    folders,
                    // A shared folder is a result of its own, too.
                    entryIds: roots.map((root) => root.id),
                    excluded: (
                        await Promise.all(
                            homes.map((path) => this.#hiddenIn(path, true)),
                        )
                    ).flat(),
                    wholeHome: homes.length > 0,
                    checkLive: true,
                };
            },
        );
        return {
            scopes: [
                {
                    ownerId: actor.user.id as number,
                    folders: [home],
                    entryIds: [],
                    excluded,
                    wholeHome: true,
                },
                ...others,
            ],
            sharesOmitted: omitted,
        };
    }

    /** The parts of a home no search of the whole of it reaches. */
    async #hiddenIn(
        home: string,
        appData: boolean,
    ): Promise<SearchScope['excluded']> {
        const paths = [
            `${home}/Trash`,
            ...(appData ? [`${home}/AppData`] : []),
        ];
        const entries = await Promise.all(
            paths.map((path) => this.stores.fsEntry.getEntryByPath(path)),
        );
        return paths.map((path, index) => ({
            path,
            id: entries[index]?.id ?? null,
        }));
    }

    /**
     * What others shared with the account or its teams, and it can read right
     * now by that: neither a link share nor a Public folder brings an item in.
     * An item inside another one here is left to that one. Items of owners who
     * have metadata off are left out, and so is what someone the account has
     * blocked shared with it. `omitted` if there was more than it looks in.
     */
    async #sharedRoots(
        actor: Actor,
    ): Promise<{ roots: FSEntry[]; omitted: boolean }> {
        const { shared, isAll } = await this.#sharedInTurn(actor);
        let roots: FSEntry[] = [];
        let left = shared;
        while (left.length > 0 && roots.length < MAX_SHARED_ROOTS) {
            const batch = left.slice(0, MAX_SHARED_ROOTS - roots.length);
            const allowed = await runWithConcurrencyLimit(
                batch,
                ACCESS_CONCURRENCY,
                (entry) => this.#isSharedByName(actor, entry),
            );
            const readable = batch.filter((_, index) => allowed[index]);
            roots = outside([...roots, ...readable], [...roots, ...readable]);
            left = outside(left.slice(batch.length), roots);
        }
        return { roots, omitted: !isAll || left.length > 0 };
    }

    /**
     * What `#sharedRoots` is to look at, the outermost first and the senders
     * taking turns, so that one who shares a lot leaves room for the others.
     */
    async #sharedInTurn(
        actor: Actor,
    ): Promise<{ shared: FSEntry[]; isAll: boolean }> {
        const holderId = actor.user.id as number;
        const [groupIds, blocks] = await Promise.all([
            this.stores.team?.listGroupIdsForUser(holderId),
            this.stores.userBlock.listByBlocker(holderId),
        ]);
        const blocked = new Set(blocks.map((row) => row.blocked_user_id));

        const senderOf = new Map<number, number>();
        let cursor: string | undefined;
        for (let i = 0; i < MAX_SHARE_PAGES; i++) {
            const page = await this.stores.share.listByHolder(holderId, {
                limit: SHARE_PAGE,
                cursor,
                groupIds: groupIds ?? [],
            });
            for (const row of page.items as ShareRow[]) {
                const sender = Number(row.issuer_user_id);
                // A team's share isn't its sender's to be blocked with.
                if (!row.holder_group_id && blocked.has(sender)) continue;
                const id = Number(row.fsentry_id);
                if (!senderOf.has(id)) senderOf.set(id, sender);
            }
            cursor = page.cursor;
            if (!cursor) break;
        }

        const entries = await this.stores.fsEntry.getEntriesByIds([
            ...senderOf.keys(),
        ]);
        const bySender = new Map<number, FSEntry[]>();
        for (const sender of senderOf.values()) bySender.set(sender, []);
        for (const [id, entry] of entries) {
            if (
                entry.userId !== holderId &&
                fileLibraryFor(this.config, entry.userId).metadata &&
                !isTrashedPath(entry.path)
            )
                bySender.get(senderOf.get(id)!)!.push(entry);
        }
        const inTurn = [...bySender.values()].flatMap((own) =>
            own
                .sort((a, b) => a.path.length - b.path.length || a.id - b.id)
                .map((entry, turn) => ({ entry, turn })),
        );
        return {
            shared: inTurn
                .sort((a, b) => a.turn - b.turn)
                .map(({ entry }) => entry),
            isAll: !cursor,
        };
    }

    // -- Results ----------------------------------------------------------

    /**
     * The live entries behind `ids`, in that order, less any that has since
     * been deleted, moved out of scope or given to someone else.
     */
    async #hydrate(ids: number[], scopes: SearchScope[]): Promise<FSEntry[]> {
        const live = await this.stores.fsEntry.getEntriesByIds(ids);
        return ids.flatMap((id) => {
            const entry = live.get(id);
            return entry && scopes.some((scope) => this.#covers(scope, entry))
                ? [entry]
                : [];
        });
    }

    #covers(scope: SearchScope, entry: FSEntry): boolean {
        if (entry.userId !== scope.ownerId || isTrashedPath(entry.path))
            return false;
        if (scope.entryIds.includes(entry.id)) return true;
        return (
            scope.folders.some((path) => isUnder(entry.path, path)) &&
            !scope.excluded.some(
                ({ path }) => entry.path === path || isUnder(entry.path, path),
            )
        );
    }
}
