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

import { ReadUnansweredError } from '../../clients/database/DatabaseClient.js';
import {
    ConcurrencyLimiter,
    runWithConcurrencyLimit,
    withTimeout,
} from '../../util/concurrency.js';
import { escapeLike } from '../../util/sqlLike.js';
import { PuterStore } from '../types.js';

/** What one owner's part of a search may reach. */
export interface SearchScope {
    ownerId: number;
    /** Folders whose contents are in scope, but not the folders themselves. */
    folders: string[];
    /** Entries in scope on their own. */
    entryIds: number[];
    /** Folders inside those that are left out, contents included. */
    excluded: Array<{ id: number | null; path: string }>;
    /** The whole home is in scope, so its size says nothing useful. */
    wholeHome?: boolean;
    /**
     * Go by each entry's own owner and path as they are now. Otherwise one that
     * was itself moved or given away still matches until it is indexed again,
     * which only someone searching their own files may be shown.
     */
    checkLive?: boolean;
}

export type SearchColumn = 'modified' | 'size' | 'name_key' | 'is_dir';

/** One thing a file has to match. `values`, `from` and `to` are index terms. */
export type SearchCondition =
    /** A word of the name or of a text value starts with this, or just has it. */
    | { type: 'word'; word: string; inside?: boolean }
    | { type: 'anyOf'; field: string; values: string[] }
    /** All different. */
    | { type: 'allOf'; field: string; values: string[] }
    /** Inclusive at both ends. */
    | { type: 'range'; field: string; from?: string; to?: string }
    | { type: 'columnIs'; column: SearchColumn; value: string | number }
    | { type: 'columnIn'; column: SearchColumn; values: Array<string | number> }
    | {
          type: 'columnRange';
          column: SearchColumn;
          from?: number;
          to?: number;
      };

export type SearchSortBy = 'modified' | 'name' | 'size';
export type SearchSortOrder = 'asc' | 'desc';

/** Where a page stopped: a sort value, and the entry id that breaks ties. */
export interface SearchPosition {
    value: string | number;
    id: number;
}

export interface SearchRow extends SearchPosition {
    ownerId: number;
}

/** A value of a field, and how many files have it. */
export interface SearchFieldValue {
    term: string;
    label: string;
    count: number;
}

/** How some of the matches use a field. */
export interface SearchFieldUse {
    field: string;
    files: number;
    /** Values over all those files, and how many of them differ. */
    values: number;
    different: number;
    /** The first and the last term in the order terms sort. */
    first: string;
    last: string;
}

/** What values that start with something have for terms. */
export interface SearchValueStart {
    from: string;
    to: string;
    /** Terms in between these count by how their label starts instead. */
    byLabel?: { from: string; to: string; label: string };
}

const VALUES_PER_FIELD = 50;
const FIELDS_IN_USE = 100;
const FIELDS_STARTING_WITH = 50;
/** Field names that start alike looked at, in either case. */
const MAX_NAMES = 1_000;
const NAMES_PER_STATEMENT = 50;
/** Term rows at either end of a field's values that say what it holds. */
const FIELD_ENDS = 50;
/** Spellings of one name told apart. */
const MAX_SPELLINGS = 10;
const MAX_LABELS = 1_000;
const OWNER_CONCURRENCY = 4;
/** Counts asked for in one statement. */
const COUNTS_PER_STATEMENT = 40;
/** Statements for totals, fields and values a process runs at a time. */
const COUNTING_STATEMENTS = 4;
/** And of those reading the rest of a walk. */
const WALKING_STATEMENTS = 8;
/** Values of one `allOf` told apart to start from the rarest. */
const ALL_OF_STARTS = 5;
/** How much further each step of a walk goes than the one before. */
const WALK_GROWTH = 10;

const SORT_COLUMNS = {
    modified: 'modified',
    name: 'name_key',
    size: 'size',
} as const satisfies Record<SearchSortBy, SearchColumn>;

const COLUMN_INDEXES: Partial<Record<SearchColumn, string>> = {
    modified: 'idx_fsentry_search_docs_modified',
    name_key: 'idx_fsentry_search_docs_name',
    size: 'idx_fsentry_search_docs_size',
};

interface Sql {
    text: string;
    params: unknown[];
}

type Reader = (sql: Sql) => Promise<Record<string, unknown>[]>;

/** What a statement starts from: a condition, the scope, or every document. */
type Driver =
    | { from: 'condition'; condition: SearchCondition }
    | { from: 'entries' }
    | { from: 'scope' }
    | { from: 'docs' };

interface OwnerPlan {
    scope: SearchScope;
    driver: Driver;
}

/** Of terms `t`, for `toFieldUse`. */
const FIELD_USE =
    't.field, COUNT(DISTINCT t.fsentry_id) AS files, COUNT(*) AS n, ' +
    'COUNT(DISTINCT t.value) AS different, ' +
    'MIN(t.value) AS lowest, MAX(t.value) AS highest';

const toFieldUse = (row: Record<string, unknown>): SearchFieldUse => ({
    field: String(row.field),
    files: Number(row.files),
    values: Number(row.n),
    different: Number(row.different),
    first: String(row.lowest),
    last: String(row.highest),
});

/** The use of one field by the files of two owners. */
const bothUses = (a: SearchFieldUse, b: SearchFieldUse): SearchFieldUse => ({
    field: a.field,
    files: a.files + b.files,
    values: a.values + b.values,
    different: Math.max(a.different, b.different),
    first: a.first < b.first ? a.first : b.first,
    last: a.last > b.last ? a.last : b.last,
});

/** The same for the spellings of one field name: `assetId` and `Asset_ID`. */
export const fieldKey = (name: string): string =>
    name.replace(/[_-]/gu, '').toLowerCase();
const FIELD_KEY = "REPLACE(REPLACE(LOWER(t.field), '_', ''), '-', '')";

const marks = (values: readonly unknown[]): string =>
    values.map(() => '?').join(', ');

const joinSql = (parts: Sql[], separator: string): Sql => ({
    text: parts.map((part) => part.text).join(separator),
    params: parts.flatMap((part) => part.params),
});

/** What a statement may start from to find all that match `condition`. */
const startsOf = (condition: SearchCondition): SearchCondition[] =>
    condition.type === 'allOf'
        ? condition.values.slice(0, ALL_OF_STARTS).map((value) => ({
              ...condition,
              type: 'anyOf',
              values: [value],
          }))
        : [condition];

/**
 * Reads of the search index. Every query takes scopes the caller has already
 * authorized, and applies the same ones to pages, totals and other counts.
 */
export class FileSearchQueryStore extends PuterStore {
    /** How much one request reads. Tests lower these. */
    static readonly limits = {
        /**
         * A page reads every match of its rarest condition up to this many, or
         * every file of its folders; over all owners, who walk past it.
         */
        pageMatches: 20_000,
        /** How far conditions are told apart when everything is counted. */
        totalMatches: 100_000,
        /** Folders holding at most this many entries are read whole. */
        pageScope: 5_000,
        totalScope: 20_000,
        /** Index rows a page may look at to choose, over all owners. */
        probes: 400_000,
        /**
         * Files one page request may walk through, over all owners. No index
         * narrows a search by words, so rare ones get this far.
         */
        walk: 200_000,
        /** Walked first, which is where a common search fills its page. */
        firstWalk: 4_000,
        /** How long the counts of one request may take together. */
        countMs: 5_000,
        /** Matches looked at to find the fields in use. */
        fieldSample: 2_000,
        /** Looked at first for the fields they have, before all matches are. */
        firstMatches: 500,
        /** Files of each spelling of a name counted before all of them are. */
        spellingFiles: 1_000,
        /** From here on it is worth counting what doesn't match instead. */
        manyMatches: 10_000,
    };

    /** Counts are slow and wanted less than anything else a process reads. */
    readonly #counting = new ConcurrencyLimiter(COUNTING_STATEMENTS);
    readonly #walking = new ConcurrencyLimiter(WALKING_STATEMENTS);

    /**
     * One page across every scope in a single order. It may be short, or empty,
     * while `next` says there is more: a request walks a bounded number of
     * files.
     */
    async page(
        scopes: SearchScope[],
        conditions: SearchCondition[],
        {
            sortBy,
            sortOrder,
            after,
            limit,
        }: {
            sortBy: SearchSortBy;
            sortOrder: SearchSortOrder;
            after?: SearchPosition;
            limit: number;
        },
    ): Promise<{ rows: SearchRow[]; next?: SearchPosition }> {
        const plans = await this.#plan(scopes, conditions, 'page', (sql) =>
            this.clients.db.read(sql.text, sql.params),
        );
        const walking = plans.filter((plan) => plan.driver.from === 'docs');
        const walk = Math.max(
            1,
            Math.floor(
                FileSearchQueryStore.limits.walk / Math.max(1, walking.length),
            ),
        );
        const parts = await runWithConcurrencyLimit(
            plans,
            OWNER_CONCURRENCY,
            (plan) =>
                this.#ownerPage(plan, conditions, {
                    column: SORT_COLUMNS[sortBy],
                    sortOrder,
                    after,
                    limit,
                    walk,
                }),
        );

        const direction = sortOrder === 'asc' ? 1 : -1;
        const compare = (a: SearchPosition, b: SearchPosition) =>
            direction * (this.#compareValues(a.value, b.value) || a.id - b.id);
        // An owner's rows past `knownTo` were not looked at, so nothing that
        // sorts after the earliest of those can be placed yet.
        const horizon = parts
            .flatMap((part) => (part.knownTo ? [part.knownTo] : []))
            .sort(compare)[0];
        const rows = parts
            .flatMap((part) => part.rows)
            .filter((row) => !horizon || compare(row, horizon) <= 0)
            .sort(compare);
        const page = rows.slice(0, limit);
        const last = rows.length > limit ? page[page.length - 1] : horizon;
        return {
            rows: page,
            ...(last ? { next: { value: last.value, id: last.id } } : {}),
        };
    }

    /** When counts that start now have to be done. */
    countDeadline(): number {
        return Date.now() + FileSearchQueryStore.limits.countMs;
    }

    /** Throws a `ReadUnansweredError` past `deadline`. */
    async count(
        scopes: SearchScope[],
        conditions: SearchCondition[],
        deadline = this.countDeadline(),
    ): Promise<number> {
        if (scopes.length === 0) return 0;
        const read = this.#countingReader(deadline);
        const matches = this.#allMatches(
            await this.#plan(scopes, conditions, 'total', read),
            conditions,
        );
        const rows = await read({
            text: `SELECT COUNT(*) AS n FROM (${matches.text}) m`,
            params: matches.params,
        });
        return Number(rows[0]?.n ?? 0);
    }

    /**
     * The fields the matches use, or just `field`, the most used first, as seen
     * in a number of them spread over all. Throws a `ReadUnansweredError` past
     * `deadline`.
     */
    async fieldsInUse(
        scopes: SearchScope[],
        conditions: SearchCondition[],
        deadline = this.countDeadline(),
        field?: string,
    ): Promise<SearchFieldUse[]> {
        if (scopes.length === 0) return [];
        const read = this.#countingReader(deadline);
        const matches = this.#allMatches(
            await this.#plan(scopes, conditions, 'total', read),
            conditions,
        );
        // Multiplying by 2^32 over the golden ratio scatters ids evenly.
        const rows = await read({
            text:
                `SELECT ${FIELD_USE} FROM (` +
                `SELECT m.id FROM (${matches.text}) m ` +
                'ORDER BY (m.id * 2654435761) % 4294967296 ' +
                `LIMIT ${FileSearchQueryStore.limits.fieldSample}` +
                `) s ${this.#orderedJoin} fsentry_search_terms t ` +
                `ON t.fsentry_id = s.id ${field ? 'AND t.field = ? ' : ''}` +
                `GROUP BY t.field ORDER BY files DESC, t.field LIMIT ${FIELDS_IN_USE}`,
            params: [...matches.params, ...(field ? [field] : [])],
        });
        return rows.map(toFieldUse);
    }

    /**
     * The most common values of each field among the matches, with counts.
     * Knowing that `atLeast` this many match only makes it faster. Throws a
     * `ReadUnansweredError` past `deadline`.
     */
    async fieldValues(
        scopes: SearchScope[],
        conditions: SearchCondition[],
        fields: string[],
        {
            deadline = this.countDeadline(),
            atLeast = 0,
        }: { deadline?: number; atLeast?: number } = {},
    ): Promise<Map<string, SearchFieldValue[]>> {
        const found = new Map<string, SearchFieldValue[]>();
        for (const field of fields) found.set(field, []);
        if (scopes.length === 0 || fields.length === 0) return found;
        const read = this.#countingReader(deadline);
        const { counted, label } = (await this.#isMost(scopes, atLeast, read))
            ? this.#allButTheRest(scopes[0]!, conditions, fields)
            : this.#byMatch(
                  this.#allMatches(
                      await this.#plan(scopes, conditions, 'total', read),
                      conditions,
                  ),
                  fields,
              );
        const rows = await read({
            text:
                `SELECT r.field, r.value, r.n, (${label.text}) AS label FROM (` +
                'SELECT c.*, ROW_NUMBER() OVER ' +
                '(PARTITION BY c.field ORDER BY c.n DESC, c.value) AS place ' +
                `FROM (${counted.text}) c` +
                `) r WHERE r.place <= ${VALUES_PER_FIELD} ORDER BY r.field, r.place`,
            params: [...label.params, ...counted.params],
        });
        for (const row of rows) {
            const term = String(row.value);
            found.get(String(row.field))?.push({
                term,
                label: String(row.label ?? term),
                count: Number(row.n),
            });
        }
        return found;
    }

    // -- By how names and values start ------------------------------------

    /**
     * The fields of the matches whose `fieldKey` starts with `start`, by name.
     * One with several spellings comes in the most common. How each is used is
     * as some of the files say. Throws a `ReadUnansweredError` past
     * `deadline`.
     */
    async fieldsStartingWith(
        scopes: SearchScope[],
        conditions: SearchCondition[],
        start: string,
        deadline = this.countDeadline(),
    ): Promise<SearchFieldUse[]> {
        if (scopes.length === 0) return [];
        const read = this.#countingReader(deadline);
        const [plans, names] = await Promise.all([
            this.#plan(scopes, conditions, 'page', read),
            this.#namesStartingWith(scopes, start, read),
        ]);
        const byKey = new Map<string, SearchFieldUse[]>();
        for (
            let i = 0;
            // The spellings of one name follow each other.
            i < names.length && byKey.size <= FIELDS_STARTING_WITH;
            i += NAMES_PER_STATEMENT
        ) {
            const some = names.slice(i, i + NAMES_PER_STATEMENT);
            const uses = await this.#usesOf(plans, conditions, some, read);
            for (const name of some) {
                const use = uses.get(name);
                if (!use) continue;
                const spellings = byKey.get(fieldKey(name));
                if (spellings) spellings.push(use);
                else byKey.set(fieldKey(name), [use]);
            }
        }
        return runWithConcurrencyLimit(
            [...byKey.values()].slice(0, FIELDS_STARTING_WITH),
            OWNER_CONCURRENCY,
            (spellings) => this.#mostCommon(plans, conditions, spellings, read),
        );
    }

    /**
     * How the matches use each of `fields`, as some of the files say, less
     * those they don't. Throws a `ReadUnansweredError` past `deadline`.
     */
    async usesOf(
        scopes: SearchScope[],
        conditions: SearchCondition[],
        fields: string[],
        deadline = this.countDeadline(),
    ): Promise<Map<string, SearchFieldUse>> {
        if (scopes.length === 0 || fields.length === 0) return new Map();
        const read = this.#countingReader(deadline);
        const plans = await this.#plan(scopes, conditions, 'page', read);
        return this.#usesOf(plans, conditions, fields, read);
    }

    /**
     * The most common values of a field that start with something, each in its
     * most common spelling, with counts. Throws a `ReadUnansweredError` past
     * `deadline`.
     */
    async valuesStartingWith(
        scopes: SearchScope[],
        conditions: SearchCondition[],
        field: string,
        { from, to, byLabel }: SearchValueStart,
        deadline = this.countDeadline(),
    ): Promise<SearchFieldValue[]> {
        if (scopes.length === 0) return [];
        const read = this.#countingReader(deadline);
        const range: SearchCondition = { type: 'range', field, from, to };
        const plans = await this.#plan(
            scopes,
            [...conditions, range],
            'page',
            read,
        );
        /** The terms that pass `test` by `columns`, the most common first. */
        const count = (columns: string[], test: Sql, limit: number): Sql => {
            const by = columns.map((column) => `t.${column}`).join(', ');
            const parts = plans.flatMap((plan) => {
                const isRarest =
                    plan.driver.from === 'condition' &&
                    plan.driver.condition === range;
                const ofField = {
                    text: `t.field = ? AND ${test.text}`,
                    params: [field, ...test.params],
                };
                const all = isRarest
                    ? [
                          this.#termRows(
                              { ...plan, driver: { from: 'docs' } },
                              conditions,
                              ofField,
                          ),
                      ]
                    : this.#manyTermRows(plan, conditions, ofField);
                return all.map((rows, i) => {
                    const sign = i === 0 ? '' : '-';
                    return {
                        text:
                            `SELECT ${by}, ${sign}COUNT(*) AS n, ${sign}COUNT(t.label) AS labels, ` +
                            'MIN(t.label) AS lowest, MAX(t.label) AS highest ' +
                            `${rows.text} GROUP BY ${by}`,
                        params: rows.params,
                    };
                });
            });
            const order = `ORDER BY n DESC, ${by} LIMIT ${limit}`;
            if (parts.length === 1)
                return { ...parts[0]!, text: `${parts[0]!.text} ${order}` };
            const { text, params } = joinSql(parts, ' UNION ALL ');
            return {
                text:
                    `SELECT ${by}, SUM(t.n) AS n, SUM(t.labels) AS labels, ` +
                    'MIN(t.lowest) AS lowest, MAX(t.highest) AS highest ' +
                    `FROM (${text}) t GROUP BY ${by} HAVING SUM(t.n) > 0 ${order}`,
                params,
            };
        };

        const starting: Sql = {
            text:
                '((t.value >= ? AND t.value <= ?)' +
                (byLabel
                    ? " OR (t.value >= ? AND t.value <= ? AND t.label LIKE ? ESCAPE '!')"
                    : '') +
                ')',
            params: [
                from,
                to,
                ...(byLabel
                    ? [
                          byLabel.from,
                          byLabel.to,
                          `${escapeLike(byLabel.label)}%`,
                      ]
                    : []),
            ],
        };
        const rows = await read(count(['value'], starting, VALUES_PER_FIELD));

        // A term without a label is spelled as it is.
        const mixed = rows
            .filter(
                (row) =>
                    Number(row.labels) > 0 &&
                    (Number(row.labels) < Number(row.n) ||
                        row.lowest !== row.highest),
            )
            .map((row) => String(row.value));
        const spelled = new Map<string, string>();
        if (mixed.length > 0) {
            const labels = await read(
                count(
                    ['value', 'label'],
                    { text: `t.value IN (${marks(mixed)})`, params: mixed },
                    MAX_LABELS,
                ),
            );
            for (const { value, label } of labels) {
                const term = String(value);
                if (!spelled.has(term))
                    spelled.set(term, String(label ?? term));
            }
        }
        return rows.map((row) => {
            const term = String(row.value);
            const label = Number(row.labels) > 0 ? String(row.lowest) : term;
            return {
                term,
                label: spelled.get(term) ?? label,
                count: Number(row.n),
            };
        });
    }

    /**
     * Names in the index that start with `start`, in the order of their keys.
     * Whether the matches have any is still to be seen.
     */
    async #namesStartingWith(
        scopes: SearchScope[],
        start: string,
        read: Reader,
    ): Promise<string[]> {
        const owners = [...new Set(scopes.map((scope) => scope.ownerId))];
        // Grouped by the owner as well, MySQL goes from name to name instead
        // of reading every term.
        const rows = await read({
            text:
                'SELECT DISTINCT n.field, n.name_key FROM (' +
                `SELECT t.field, ${FIELD_KEY} AS name_key FROM fsentry_search_terms t ` +
                `WHERE t.user_id IN (${marks(owners)}) AND ${FIELD_KEY} LIKE ? ESCAPE '!' ` +
                'GROUP BY t.user_id, t.field' +
                `) n ORDER BY n.name_key, n.field LIMIT ${MAX_NAMES}`,
            params: [...owners, `${escapeLike(start)}%`],
        });
        return rows.map((row) => String(row.field));
    }

    async #usesOf(
        plans: OwnerPlan[],
        conditions: SearchCondition[],
        fields: string[],
        read: Reader,
    ): Promise<Map<string, SearchFieldUse>> {
        const few = plans.filter((plan) => plan.driver.from !== 'docs');
        const many = plans.filter((plan) => plan.driver.from === 'docs');
        const found = await runWithConcurrencyLimit(
            [...(few.length > 0 ? [few] : []), ...many.map((plan) => [plan])],
            OWNER_CONCURRENCY,
            (group) => this.#usesIn(group, conditions, fields, read),
        );
        const uses = new Map<string, SearchFieldUse>();
        for (const use of found.flat()) {
            const other = uses.get(use.field);
            uses.set(use.field, other ? bothUses(other, use) : use);
        }
        return uses;
    }

    /**
     * The same for owners that all have few matches, or for one with many. The
     * first matches have most fields; only the others are looked for in all.
     */
    async #usesIn(
        plans: OwnerPlan[],
        conditions: SearchCondition[],
        fields: string[],
        read: Reader,
    ): Promise<SearchFieldUse[]> {
        const useIn = async ({ text, params }: Sql) =>
            (
                await read({
                    text: `SELECT ${FIELD_USE} FROM ${text} GROUP BY t.field`,
                    params,
                })
            ).map(toFieldUse);
        const { firstMatches } = FileSearchQueryStore.limits;
        const isMany = plans[0]!.driver.from === 'docs';
        const seen: SearchFieldUse[] = [];
        let unseen = fields;
        // The ends of a field say more, and all of an owner's files have them.
        if (!isMany || conditions.length > 0) {
            const matches = this.#allMatches(plans, conditions);
            const first = await read({
                ...matches,
                text: `${matches.text} LIMIT ${firstMatches}`,
            });
            if (first.length === 0) return [];
            seen.push(
                ...(await useIn({
                    text:
                        'fsentry_search_terms t ' +
                        `WHERE t.fsentry_id IN (${marks(first)}) AND t.field IN (${marks(fields)})`,
                    params: [...first.map((row) => Number(row.id)), ...fields],
                })),
            );
            if (first.length < firstMatches) return seen;
            const names = seen.map((use) => use.field);
            unseen = fields.filter((field) => !names.includes(field));
            if (unseen.length === 0) return seen;
        }
        if (isMany) {
            const ends = this.#endsOf(plans[0]!, conditions, unseen);
            return [
                ...seen,
                ...(await useIn({
                    text:
                        `(${ends.text}) s ${this.#orderedJoin} fsentry_search_terms t ` +
                        'ON t.fsentry_id = s.id AND t.field = s.field',
                    params: ends.params,
                })),
            ];
        }
        const matches = this.#allMatches(plans, conditions);
        return [
            ...seen,
            ...(await useIn({
                text: `(${matches.text}) m ${this.#termsOf(unseen)}`,
                params: [...matches.params, ...unseen],
            })),
        ];
    }

    /** Files with the first and the last values of each field, by `id`. */
    #endsOf(
        plan: OwnerPlan,
        conditions: SearchCondition[],
        fields: string[],
    ): Sql {
        const ends = fields.flatMap((field, i) =>
            ['ASC', 'DESC'].map((order) => {
                const rows = this.#termRows(plan, conditions, {
                    text: 't.field = ?',
                    params: [field],
                });
                return {
                    text:
                        `SELECT * FROM (SELECT t.fsentry_id AS id, t.field ${rows.text} ` +
                        `ORDER BY t.value ${order}, t.fsentry_id ${order} ` +
                        `LIMIT ${FIELD_ENDS}) ${order.toLowerCase()}${i}`,
                    params: rows.params,
                };
            }),
        );
        return joinSql(ends, ' UNION ');
    }

    /** Of the spellings of one field name, that of the most files. */
    async #mostCommon(
        plans: OwnerPlan[],
        conditions: SearchCondition[],
        spellings: SearchFieldUse[],
        read: Reader,
    ): Promise<SearchFieldUse> {
        const { spellingFiles } = FileSearchQueryStore.limits;
        let left = [...spellings]
            .sort((a, b) => b.files - a.files)
            .slice(0, MAX_SPELLINGS);
        // Few have more than one that is on many files.
        for (const limit of [`LIMIT ${spellingFiles}`, '']) {
            if (left.length === 1) break;
            const sizes = await Promise.all(
                left.map(async ({ field }) => {
                    const files = joinSql(
                        plans.map((plan) => {
                            const rows = this.#termRows(plan, conditions, {
                                text: 't.field = ?',
                                params: [field],
                            });
                            return {
                                text: `SELECT COUNT(*) AS n FROM (SELECT DISTINCT t.fsentry_id AS id ${rows.text} ${limit}) f`,
                                params: rows.params,
                            };
                        }),
                        ' UNION ALL ',
                    );
                    const counts = (await read(files)).map(({ n }) =>
                        Number(n),
                    );
                    return {
                        n: counts.reduce((sum, n) => sum + n, 0),
                        // There can be more than were counted.
                        isCut: limit !== '' && counts.includes(spellingFiles),
                    };
                }),
            );
            const most = Math.max(...sizes.map(({ n }) => n));
            left = left.filter(
                (_, i) => sizes[i]!.isCut || sizes[i]!.n === most,
            );
        }
        return left[0]!;
    }

    /**
     * As `#termRows`, for when many terms pass `test`, and perhaps in two
     * parts: the second is to be taken off the first. Looking up what is hidden
     * of a whole home is less work than checking where every file is.
     */
    #manyTermRows(
        plan: OwnerPlan,
        conditions: SearchCondition[],
        test: Sql,
    ): Sql[] {
        const { scope, driver } = plan;
        const isAllBut =
            driver.from === 'docs' &&
            conditions.length === 0 &&
            scope.wholeHome &&
            !scope.checkLive;
        if (!isAllBut) return [this.#termRows(plan, conditions, test)];
        const all: Sql = {
            text: `FROM fsentry_search_terms t WHERE t.user_id = ? AND ${test.text}`,
            params: [scope.ownerId, ...test.params],
        };
        if (scope.excluded.length === 0) return [all];
        const hidden = this.#scopeRows({
            ...scope,
            folders: scope.excluded.map(({ path }) => path),
            entryIds: scope.excluded.flatMap(({ id }) => (id ? [id] : [])),
        });
        return [
            all,
            {
                text:
                    `FROM (SELECT ${hidden.text}) k ${this.#orderedJoin} fsentry_search_terms t ` +
                    `ON t.fsentry_id = k.id WHERE t.user_id = ? AND ${test.text}`,
                params: [...hidden.params, ...all.params],
            },
        ];
    }

    /**
     * The terms `t` of the matches that pass `test`, which names their field.
     * Comes without its `SELECT`. Read from the terms themselves unless `plan`
     * has something with fewer files to start from.
     */
    #termRows(
        { scope, driver }: OwnerPlan,
        conditions: SearchCondition[],
        test: Sql,
    ): Sql {
        if (driver.from !== 'docs') {
            const matches = this.#matches(
                { scope, driver },
                conditions,
                'd.fsentry_id AS id',
            );
            return {
                text: `FROM (${matches.text}) m ${this.#orderedJoin} fsentry_search_terms t ON t.fsentry_id = m.id WHERE ${test.text}`,
                params: [...matches.params, ...test.params],
            };
        }
        const { joins, where } = this.#tests(scope, conditions);
        return {
            text:
                `FROM fsentry_search_terms t ${this.#orderedJoin} fsentry_search_docs d ` +
                `ON d.user_id = t.user_id AND d.fsentry_id = t.fsentry_id ${joins} ` +
                `WHERE t.user_id = ? AND ${test.text} AND ${where.text}`,
            params: [scope.ownerId, ...test.params, ...where.params],
        };
    }

    // -- Counts of every value --------------------------------------------

    /** Whether these are most of an owner's files, where the rest count faster. */
    async #isMost(
        scopes: SearchScope[],
        matches: number,
        read: Reader,
    ): Promise<boolean> {
        if (
            scopes.length !== 1 ||
            matches < FileSearchQueryStore.limits.manyMatches
        )
            return false;
        const [row] = await read({
            text: 'SELECT COUNT(*) AS n FROM fsentry_search_docs d WHERE d.user_id = ?',
            params: [scopes[0]!.ownerId],
        });
        return matches * 4 > Number(row?.n) * 3;
    }

    /**
     * Counts of each value, from the terms of every match. `label` is for the
     * few returned, as no index holds it, and comes from a file that matched.
     */
    #byMatch(matches: Sql, fields: string[]): { counted: Sql; label: Sql } {
        return {
            counted: {
                text:
                    'SELECT t.field, t.value, COUNT(*) AS n, MIN(t.fsentry_id) AS sample ' +
                    `FROM (${matches.text}) m ${this.#termsOf(fields)} ` +
                    'GROUP BY t.field, t.value',
                params: [...matches.params, ...fields],
            },
            label: {
                text: 'SELECT s.label FROM fsentry_search_terms s WHERE s.fsentry_id = r.sample AND s.field = r.field AND s.value = r.value',
                params: [],
            },
        };
    }

    /**
     * The same counts as those of everything the owner has, which one index
     * holds in order, less those of the files that don't match.
     */
    #allButTheRest(
        scope: SearchScope,
        conditions: SearchCondition[],
        fields: string[],
    ): { counted: Sql; label: Sql } {
        const { joins, where } = this.#tests(scope, conditions);
        const rest = this.#tests(scope, conditions, 'LEFT JOIN');
        return {
            counted: {
                text:
                    'SELECT v.field, v.value, SUM(v.n) AS n FROM (' +
                    'SELECT t.field, t.value, COUNT(*) AS n FROM fsentry_search_terms t ' +
                    `WHERE t.user_id = ? AND t.field IN (${marks(fields)}) ` +
                    'GROUP BY t.field, t.value UNION ALL ' +
                    'SELECT t.field, t.value, -COUNT(*) AS n FROM (' +
                    `SELECT d.fsentry_id AS id FROM fsentry_search_docs d ${this.#useIndex()} ${rest.joins} ` +
                    `WHERE d.user_id = ? AND (${rest.where.text}) IS NOT TRUE` +
                    `) m ${this.#termsOf(fields)} GROUP BY t.field, t.value` +
                    ') v GROUP BY v.field, v.value HAVING SUM(v.n) > 0',
                params: [
                    scope.ownerId,
                    ...fields,
                    scope.ownerId,
                    ...rest.where.params,
                    ...fields,
                ],
            },
            label: {
                text:
                    `SELECT s.label FROM fsentry_search_terms s ${this.#orderedJoin} ` +
                    `fsentry_search_docs d ON d.user_id = s.user_id AND d.fsentry_id = s.fsentry_id ${joins} ` +
                    'WHERE s.user_id = ? AND s.field = r.field AND s.value = r.value ' +
                    `AND ${where.text} ORDER BY s.fsentry_id LIMIT 1`,
                params: [scope.ownerId, ...where.params],
            },
        };
    }

    /** Joins the terms `t` of these fields to the ids of `m`. */
    #termsOf(fields: string[]): string {
        return (
            `${this.#orderedJoin} fsentry_search_terms t ` +
            `ON t.fsentry_id = m.id AND t.field IN (${marks(fields)})`
        );
    }

    /**
     * Reads for counts: a few at a time in the whole process, never in a batch
     * with other reads. Each answers by `deadline`, but keeps its place among
     * the few until the database is done with it.
     */
    #countingReader(deadline: number): Reader {
        const makeError = () => new ReadUnansweredError();
        return (sql) => {
            const ms = deadline - Date.now();
            return withTimeout(
                this.#counting.run(
                    () =>
                        this.clients.db.readAlone(sql.text, sql.params, {
                            deadline,
                        }),
                    { ms, makeError },
                ),
                ms,
                makeError,
            );
        };
    }

    // -- Planning ---------------------------------------------------------

    /**
     * Pick what each owner's statement starts from: the rarest condition, or a
     * small scope, or else every document. A page stops early when it reads
     * documents in sort order, so there a common condition is only checked; a
     * total reads every match, so starting from any condition is less work.
     */
    async #plan(
        scopes: SearchScope[],
        conditions: SearchCondition[],
        purpose: 'page' | 'total',
        read: Reader,
    ): Promise<OwnerPlan[]> {
        const { limits } = FileSearchQueryStore;
        const paging = purpose === 'page';
        const wanted: Array<{ plan: number; driver: Driver; rows: Sql }> = [];
        for (const [plan, scope] of scopes.entries()) {
            if (scope.folders.length === 0) continue;
            for (const condition of conditions.flatMap(startsOf)) {
                const rows = this.#conditionRows(scope.ownerId, condition);
                if (!rows) continue;
                wanted.push({
                    plan,
                    driver: { from: 'condition', condition },
                    rows,
                });
            }
        }
        // Conditions and folders share what a page may look at.
        const folders = scopes.filter(
            (scope) => scope.folders.length > 0 && !scope.wholeHome,
        );
        const share = paging
            ? Math.floor(
                  limits.probes / Math.max(1, wanted.length + folders.length),
              )
            : Infinity;
        const cap = Math.min(
            paging ? limits.pageMatches : limits.totalMatches,
            share,
        );
        const rarest = new Map<number, { n: number; driver: Driver }>();
        for (const { plan, driver, n } of await this.#runCounts(
            wanted,
            cap,
            read,
        )) {
            if (paging && n > cap) continue;
            if (n >= (rarest.get(plan)?.n ?? Infinity)) continue;
            rarest.set(plan, { n, driver });
        }

        const unplanned = scopes.flatMap((scope, plan) =>
            scope.folders.length > 0 &&
            !scope.wholeHome &&
            (rarest.get(plan)?.n ?? Infinity) > limits.pageScope
                ? [
                      {
                          plan,
                          driver: { from: 'scope' } as Driver,
                          rows: this.#folderRows(scope),
                      },
                  ]
                : [],
        );
        const small = Math.min(
            paging ? limits.pageScope : limits.totalScope,
            share,
        );
        for (const { plan, driver, n } of await this.#runCounts(
            unplanned,
            small,
            read,
        )) {
            if (n <= small && n < (rarest.get(plan)?.n ?? Infinity))
                rarest.set(plan, { n, driver });
        }

        if (paging) {
            // The fewest first, so that as few owners as possible walk.
            let room = limits.pageMatches;
            for (const [plan, { n }] of [...rarest].sort(
                ([, a], [, b]) => a.n - b.n,
            )) {
                if (n <= room) room -= n;
                else rarest.delete(plan);
            }
        }

        return scopes.map((scope, plan) => ({
            scope,
            driver:
                scope.folders.length === 0
                    ? { from: 'entries' }
                    : (rarest.get(plan)?.driver ?? { from: 'docs' }),
        }));
    }

    /** How many rows each has, counting no further than `cap` + 1. */
    async #runCounts<T extends { rows: Sql }>(
        wanted: T[],
        cap: number,
        read: Reader,
    ): Promise<Array<T & { n: number }>> {
        const groups: Array<Array<[number, T]>> = [];
        for (const [i, item] of wanted.entries()) {
            if (i % COUNTS_PER_STATEMENT === 0) groups.push([]);
            groups[groups.length - 1]!.push([i, item]);
        }
        const counted = await runWithConcurrencyLimit(
            groups,
            OWNER_CONCURRENCY,
            async (group) => {
                const statement = joinSql(
                    group.map(([i, item]) => ({
                        text: `SELECT ${i} AS i, COUNT(*) AS n FROM (SELECT ${item.rows.text} LIMIT ${cap + 1}) c${i}`,
                        params: item.rows.params,
                    })),
                    ' UNION ALL ',
                );
                return read(statement);
            },
        );
        return counted
            .flat()
            .map((row) => ({ ...wanted[Number(row.i)]!, n: Number(row.n) }));
    }

    /**
     * The index rows behind a condition, or null when no index holds them. The
     * statement comes without its `SELECT`, for the caller to add `DISTINCT`.
     */
    #conditionRows(ownerId: number, condition: SearchCondition): Sql | null {
        const term = this.#termTest(condition);
        if (term) {
            return {
                text: `t.fsentry_id AS id FROM fsentry_search_terms t WHERE t.user_id = ? AND ${term.text}`,
                params: [ownerId, ...term.params],
            };
        }
        const column = this.#columnTest(condition);
        if (!column || !COLUMN_INDEXES[column.column]) return null;
        return {
            text: `d.fsentry_id AS id FROM fsentry_search_docs d WHERE d.user_id = ? AND ${column.text}`,
            params: [ownerId, ...column.params],
        };
    }

    /**
     * Every entry under the scope's folders, and perhaps a few beside them.
     * Also without its `SELECT`.
     */
    #folderRows(scope: SearchScope): Sql {
        // On MySQL a `LIKE 'x/%'` range stops short of names that start with a
        // supplementary character; '0' is what sorts next after '/'.
        const under = this.clients.db.case<(folder: string) => Sql>({
            mysql: (folder) => ({
                text: '(f.path >= ? AND f.path < ?)',
                params: [`${folder}/`, `${folder}0`],
            }),
            otherwise: (folder) => ({
                text: "f.path LIKE ? ESCAPE '!'",
                params: [`${escapeLike(folder)}/%`],
            }),
        });
        const tests = joinSql(scope.folders.map(under), ' OR ');
        return {
            text: `f.id AS id FROM fsentries f WHERE (${tests.text})`,
            params: tests.params,
        };
    }

    #scopeRows(scope: SearchScope): Sql {
        const inside = this.#folderRows(scope);
        if (scope.entryIds.length === 0) return inside;
        return {
            text: `${inside.text} UNION SELECT f.id AS id FROM fsentries f WHERE f.id IN (${marks(scope.entryIds)})`,
            params: [...inside.params, ...scope.entryIds],
        };
    }

    // -- Matching ---------------------------------------------------------

    async #ownerPage(
        { scope, driver }: OwnerPlan,
        conditions: SearchCondition[],
        {
            column,
            sortOrder,
            after,
            limit,
            walk,
        }: {
            column: (typeof SORT_COLUMNS)[SearchSortBy];
            sortOrder: SearchSortOrder;
            after?: SearchPosition;
            limit: number;
            walk: number;
        },
    ): Promise<{ rows: SearchRow[]; knownTo?: SearchPosition }> {
        const page = async (
            from: SearchPosition | undefined,
            to: SearchPosition | undefined,
            count: number,
            { slow = false } = {},
        ): Promise<SearchRow[]> => {
            const matches = this.#matches(
                { scope, driver },
                conditions,
                `d.fsentry_id AS id, d.${column} AS value`,
                {
                    bounds: this.#between(column, sortOrder, from, to),
                    walkBy: driver.from === 'docs' ? column : undefined,
                },
            );
            const { db } = this.clients;
            const sql = `${matches.text} ${this.#order(column, sortOrder)} LIMIT ${count}`;
            const found = await (slow
                ? this.#walking.run(() => db.readAlone(sql, matches.params))
                : db.read(sql, matches.params));
            return found.map((row) => ({
                ...this.#position(row, column),
                ownerId: scope.ownerId,
            }));
        };

        const wanted = limit + 1;
        const rows: SearchRow[] = [];
        let knownTo: SearchPosition | undefined;
        if (driver.from !== 'docs') {
            rows.push(...(await page(after, undefined, wanted)));
        } else {
            const { firstWalk } = FileSearchQueryStore.limits;
            for (
                let walked = 0, next = firstWalk;
                walked < walk;
                next *= WALK_GROWTH
            ) {
                const step = Math.min(next, walk - walked);
                const from: SearchPosition | undefined = knownTo ?? after;
                knownTo = await this.#walkEnd(scope, conditions, {
                    column,
                    sortOrder,
                    from,
                    step,
                });
                rows.push(
                    ...(await page(from, knownTo, wanted - rows.length, {
                        slow: walked > 0,
                    })),
                );
                walked += step;
                if (!knownTo || rows.length >= wanted) break;
            }
        }
        return {
            rows,
            knownTo: rows.length >= wanted ? rows[wanted - 1] : knownTo,
        };
    }

    /** The document `step` places after `from`, or undefined past the last. */
    async #walkEnd(
        scope: SearchScope,
        conditions: SearchCondition[],
        {
            column,
            sortOrder,
            from,
            step,
        }: {
            column: SearchColumn;
            sortOrder: SearchSortOrder;
            from?: SearchPosition;
            step: number;
        },
    ): Promise<SearchPosition | undefined> {
        // Only what narrows the walk itself; the rest is checked along it.
        const where = joinSql(
            [
                { text: 'd.user_id = ?', params: [scope.ownerId] },
                ...this.#between(column, sortOrder, from),
                ...conditions.flatMap((condition) => {
                    const test = this.#columnTest(condition);
                    return test?.column === column ? [test] : [];
                }),
            ],
            ' AND ',
        );
        const [row] = await this.clients.db.read(
            `SELECT d.${column} AS value, d.fsentry_id AS id FROM fsentry_search_docs d ` +
                `${this.#useIndex(column)} WHERE ${where.text} ` +
                `${this.#order(column, sortOrder)} LIMIT 1 OFFSET ${step - 1}`,
            where.params,
        );
        return row ? this.#position(row, column) : undefined;
    }

    #order(column: SearchColumn, sortOrder: SearchSortOrder): string {
        return `ORDER BY d.${column} ${sortOrder}, d.fsentry_id ${sortOrder}`;
    }

    /**
     * After `from`, and up to `to` itself. The lone comparison on the column is
     * redundant, but it is the part an index range can use.
     */
    #between(
        column: SearchColumn,
        sortOrder: SearchSortOrder,
        from?: SearchPosition,
        to?: SearchPosition,
    ): Sql[] {
        const [after, before] = sortOrder === 'asc' ? ['>', '<'] : ['<', '>'];
        const bounds: Sql[] = [];
        if (from)
            bounds.push({
                text: `d.${column} ${after}= ? AND (d.${column} ${after} ? OR d.fsentry_id ${after} ?)`,
                params: [from.value, from.value, from.id],
            });
        if (to)
            bounds.push({
                text: `d.${column} ${before}= ? AND (d.${column} ${before} ? OR d.fsentry_id ${before}= ?)`,
                params: [to.value, to.value, to.id],
            });
        return bounds;
    }

    /** Orders sort values as the database does, for merging its rows. */
    #compareValues(a: string | number, b: string | number): number {
        if (typeof a === 'number' && typeof b === 'number') return a - b;
        // Trailing spaces don't count in MySQL's comparisons.
        const bytes = this.clients.db.case<(value: string | number) => Buffer>({
            mysql: (value) => Buffer.from(String(value).replace(/ +$/u, '')),
            otherwise: (value) => Buffer.from(String(value)),
        });
        return Buffer.compare(bytes(a), bytes(b));
    }

    #position(
        row: Record<string, unknown>,
        column: SearchColumn,
    ): SearchPosition {
        return {
            value:
                column === 'name_key' ? String(row.value) : Number(row.value),
            id: Number(row.id),
        };
    }

    /** The matches of every owner as one list of ids. */
    #allMatches(plans: OwnerPlan[], conditions: SearchCondition[]): Sql {
        return joinSql(
            plans.map((plan) =>
                this.#matches(plan, conditions, 'd.fsentry_id AS id'),
            ),
            ' UNION ALL ',
        );
    }

    #matches(
        { scope, driver }: OwnerPlan,
        conditions: SearchCondition[],
        columns: string,
        { bounds = [], walkBy }: { bounds?: Sql[]; walkBy?: SearchColumn } = {},
    ): Sql {
        const driving =
            driver.from === 'condition' ? driver.condition : undefined;
        const drivingTerm = driving && this.#termTest(driving);
        let from: Sql;
        if (drivingTerm || driver.from === 'scope') {
            const rows = drivingTerm
                ? this.#conditionRows(scope.ownerId, driving!)!
                : this.#scopeRows(scope);
            // One value names a file once; several, or a range, may repeat it.
            const once =
                !drivingTerm ||
                (driving!.type === 'anyOf' && driving!.values.length === 1);
            from = {
                text: `(SELECT ${once ? '' : 'DISTINCT '}${rows.text}) k ${this.#orderedJoin} fsentry_search_docs d ON d.fsentry_id = k.id`,
                params: rows.params,
            };
        } else {
            const column =
                walkBy ??
                (driving ? this.#columnTest(driving)?.column : undefined);
            from = {
                text: `fsentry_search_docs d ${this.#useIndex(column)}`,
                params: [],
            };
        }
        const { joins, where } = this.#tests(
            scope,
            conditions.filter(
                (condition) => !(condition === driving && drivingTerm),
            ),
        );
        const tests = joinSql(
            [
                { text: 'd.user_id = ?', params: [scope.ownerId] },
                ...bounds,
                where,
            ],
            ' AND ',
        );
        return {
            text: `SELECT ${columns} FROM ${from.text} ${joins} WHERE ${tests.text}`,
            params: [...from.params, ...tests.params],
        };
    }

    /**
     * What makes a document `d` of the scope's owner a match, and the tables
     * besides it that this reads.
     */
    #tests(
        scope: SearchScope,
        conditions: SearchCondition[],
        join = this.#orderedJoin,
    ): { joins: string; where: Sql } {
        const tests = conditions.map((condition) => this.#test(condition));
        const inScope: Sql[] = [];
        let joins = '';
        if (scope.entryIds.length > 0) {
            inScope.push({
                text: `d.fsentry_id IN (${marks(scope.entryIds)})`,
                params: scope.entryIds,
            });
        }
        if (scope.checkLive) {
            joins = `${join} fsentries f ON f.id = d.fsentry_id`;
            tests.push({ text: 'f.user_id = ?', params: [scope.ownerId] });
            inScope.push(
                ...scope.folders.map((path) => this.#under('f.path', path)),
            );
            for (const { path } of scope.excluded) {
                const under = this.#under('f.path', path, true);
                tests.push({ ...under, text: `NOT (${under.text})` });
            }
        } else if (scope.folders.length > 0) {
            // By the live folder a file was in when it was indexed: few rows
            // for many files, and moving a folder leaves the index alone.
            joins = `${join} fsentries p ON p.id = d.parent_id`;
            inScope.push(
                ...scope.folders.map((path) =>
                    this.#under('p.path', path, true),
                ),
            );
            for (const { id, path } of scope.excluded) {
                const under = this.#under('p.path', path, true);
                tests.push({ ...under, text: `NOT (${under.text})` });
                if (id !== null)
                    tests.push({ text: 'd.fsentry_id <> ?', params: [id] });
            }
        }
        const scoped = joinSql(inScope, ' OR ');
        tests.push({ ...scoped, text: `(${scoped.text})` });
        return { joins, where: joinSql(tests, ' AND ') };
    }

    /**
     * `column` is below `path`, or with `orSame` is `path` itself. Compared
     * byte for byte: the column's own collation takes some different names for
     * the same one.
     */
    #under(column: 'f.path' | 'p.path', path: string, orSame = false): Sql {
        const prefix = `${path}/`;
        const cut = this.clients.db.case({
            mysql: `SUBSTR(${orSame ? `CONCAT(${column}, '/')` : column}, 1, ?) COLLATE utf8mb4_bin`,
            otherwise: `SUBSTR(${orSame ? `${column} || '/'` : column}, 1, ?)`,
        });
        return { text: `${cut} = ?`, params: [[...prefix].length, prefix] };
    }

    /** `condition` as asked of one document `d`. */
    #test(condition: SearchCondition): Sql {
        if (condition.type === 'word') {
            const start = condition.inside ? '%' : '% ';
            return {
                text: "d.words LIKE ? ESCAPE '!'",
                params: [`${start}${escapeLike(condition.word)}%`],
            };
        }
        if (condition.type === 'allOf') {
            const { field, values } = condition;
            return {
                text:
                    '(SELECT COUNT(*) FROM fsentry_search_terms t WHERE t.fsentry_id = d.fsentry_id ' +
                    `AND t.field = ? AND t.value IN (${marks(values)})) = ${values.length}`,
                params: [field, ...values],
            };
        }
        const column = this.#columnTest(condition);
        if (column) return column;
        const term = this.#termTest(condition)!;
        return {
            text: `EXISTS (SELECT ${this.#probe} 1 FROM fsentry_search_terms t WHERE t.fsentry_id = d.fsentry_id AND ${term.text})`,
            params: term.params,
        };
    }

    /** `condition` as asked of a term row `t`, or null when it isn't by value. */
    #termTest(condition: SearchCondition): Sql | null {
        switch (condition.type) {
            case 'anyOf':
                return {
                    text: `t.field = ? AND t.value IN (${marks(condition.values)})`,
                    params: [condition.field, ...condition.values],
                };
            case 'range':
                return joinSql(
                    [
                        { text: 't.field = ?', params: [condition.field] },
                        ...(condition.from !== undefined
                            ? [
                                  {
                                      text: 't.value >= ?',
                                      params: [condition.from],
                                  },
                              ]
                            : []),
                        ...(condition.to !== undefined
                            ? [{ text: 't.value <= ?', params: [condition.to] }]
                            : []),
                    ],
                    ' AND ',
                );
            default:
                return null;
        }
    }

    #columnTest(
        condition: SearchCondition,
    ): (Sql & { column: SearchColumn }) | null {
        if (condition.type === 'columnIs') {
            const { column, value } = condition;
            return {
                column,
                text: `d.${column} = ?`,
                params: [
                    column === 'is_dir'
                        ? this.clients.db.booleanValue(Boolean(value))
                        : value,
                ],
            };
        }
        if (condition.type === 'columnIn') {
            return {
                column: condition.column,
                text: `d.${condition.column} IN (${marks(condition.values)})`,
                params: condition.values,
            };
        }
        if (condition.type === 'columnRange') {
            const { column, from, to } = condition;
            return {
                column,
                ...joinSql(
                    [
                        ...(from !== undefined
                            ? [{ text: `d.${column} >= ?`, params: [from] }]
                            : []),
                        ...(to !== undefined
                            ? [{ text: `d.${column} <= ?`, params: [to] }]
                            : []),
                    ],
                    ' AND ',
                ),
            };
        }
        return null;
    }

    // MySQL's own pick swaps the order or sorts everything on a cold guess;
    // the plan already says which side is small.
    get #orderedJoin(): string {
        return this.clients.db.case({
            mysql: 'STRAIGHT_JOIN',
            sqlite: 'CROSS JOIN',
            otherwise: 'JOIN',
        });
    }

    // Look each document up. Left to choose, MySQL makes joins of these: it may
    // read the terms of every owner first, and spends minutes on the order of a
    // dozen of them.
    get #probe(): string {
        return this.clients.db.case({
            mysql: '/*+ NO_SEMIJOIN() */',
            otherwise: '',
        });
    }

    // An owner's documents in the order of a column, or as they are stored. Left
    // to choose, MySQL may read them all through an index, one by one.
    #useIndex(column?: SearchColumn): string {
        return this.clients.db.case({
            mysql: `FORCE INDEX (${column ? COLUMN_INDEXES[column] : 'PRIMARY'})`,
            otherwise: '',
        });
    }
}
