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

import { HttpError } from '../../core/http/HttpError.js';
import { isRecord } from '../../core/http/requestBody.js';
import type {
    SearchColumn,
    SearchCondition,
    SearchSortBy,
    SearchSortOrder,
} from '../../stores/fileSearch/FileSearchQueryStore.js';
import { FIELD_NAME, isCalendarDate } from '../fileMetadata/standardFields.js';
import {
    matchesInside,
    nameKey,
    splitWords,
    termRange,
    termValue,
} from './normalise.js';

/** What one `where` key asks for. */
export interface SearchFilter {
    field: string;
    /**
     * Equals, or any of: left out when the field's own values are counted, so
     * that the values not picked stay on offer.
     */
    pick: boolean;
    conditions: SearchCondition[];
}

/** What a search looks for, and where. */
export interface FileSearchQuery {
    /** The folder to search below, as the client addresses it. */
    path?: string;
    /**
     * Every one has to be in some word of the file, or start one if it is
     * short. These come from the first `MAX_WORDS` different words of the
     * query; any after that are not looked for, so that pasting a paragraph
     * still finds its file.
     */
    words: string[];
    filters: SearchFilter[];
    /** The query has text but no word in it, which no file matches. */
    matchesNothing: boolean;
}

export interface FileSearchRequest extends FileSearchQuery {
    sortBy: SearchSortBy;
    sortOrder: SearchSortOrder;
    limit: number;
    cursor?: string;
    includeTotal: boolean;
    customMetadata: boolean;
}

export interface FileSearchCountsRequest extends FileSearchQuery {
    /** Whose values to count; undefined for those most in use. */
    fields?: string[];
    /** Asks for the fields in use whose names start with this, any if empty. */
    fieldPrefix?: string;
    /** Asks only for the values of `fields` that start with this. */
    valuePrefix?: string;
}

/** Any of these in a request asks for the search described in this file. */
const SEARCH_PARAMS = [
    'path',
    'where',
    'sortBy',
    'sortOrder',
    'cursor',
    'includeTotal',
    'customMetadata',
];

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_QUERY_LENGTH = 1000;
const MAX_WORDS = 20;
const MAX_FILTERS = 20;
const MAX_FILTER_VALUES = 100;
/**
 * And in all of `where`. A count repeats them for each owner it searches, and
 * databases limit the parameters of a statement.
 */
const MAX_ALL_FILTER_VALUES = 200;
/** As long as the longest text a file can have. */
const MAX_VALUE_LENGTH = 2000;
/** Fields one request counts the values of. */
export const MAX_COUNTED_FIELDS = 10;
/** A term keeps about as much of the text it comes from. */
const MAX_PREFIX_LENGTH = 100;

/** Of the file itself: filters take them, but no values of theirs are counted. */
const FILE_PROPERTIES = ['name', 'modified', 'size', 'isDir'];
const SORT_FIELDS: readonly SearchSortBy[] = ['modified', 'name', 'size'];
const SORT_ORDERS: readonly SearchSortOrder[] = ['asc', 'desc'];
const DATE_TIME =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u;
const DAY_SECONDS = 24 * 60 * 60;

type Scalar = string | number | boolean;
type Range = { from?: Scalar; to?: Scalar };
type Wanted =
    | { type: 'anyOf'; values: Scalar[] }
    | { type: 'allOf'; values: Scalar[] }
    | ({ type: 'range' } & Range);

const badRequest = (message: string): HttpError =>
    new HttpError(400, message, { legacyCode: 'bad_request' });

const given = (value: unknown): boolean =>
    value !== undefined && value !== null;

/** Whether filters by `field` go by the file itself. */
export const isFileProperty = (field: string): boolean =>
    FILE_PROPERTIES.includes(field);

/** Whether a `/fs/search` body asks for more than a name search. */
export const isFileSearchRequest = (body: Record<string, unknown>): boolean =>
    SEARCH_PARAMS.some((param) => Object.hasOwn(body, param));

// -- Filters ----------------------------------------------------------

const readScalar = (field: string, value: unknown): Scalar => {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (
        typeof value === 'string' &&
        value.trim() !== '' &&
        value.length <= MAX_VALUE_LENGTH
    )
        return value;
    throw badRequest(
        `\`where.${field}\` takes text of up to ${MAX_VALUE_LENGTH} characters, numbers and booleans`,
    );
};

const readList = (field: string, value: unknown): Scalar[] => {
    if (
        !Array.isArray(value) ||
        value.length === 0 ||
        value.length > MAX_FILTER_VALUES
    )
        throw badRequest(
            `\`where.${field}\` takes a list of 1 to ${MAX_FILTER_VALUES} values`,
        );
    return value.map((item) => readScalar(field, item));
};

const readWanted = (field: string, value: unknown): Wanted => {
    if (Array.isArray(value))
        return { type: 'anyOf', values: readList(field, value) };
    if (!isRecord(value))
        return { type: 'anyOf', values: [readScalar(field, value)] };

    const keys = Object.keys(value).filter((key) => given(value[key]));
    if (keys.length === 1 && keys[0] === 'all')
        return { type: 'allOf', values: readList(field, value.all) };
    if (
        keys.length > 0 &&
        keys.every((key) => key === 'from' || key === 'to')
    ) {
        const range: Range = {};
        if (given(value.from)) range.from = readScalar(field, value.from);
        if (given(value.to)) range.to = readScalar(field, value.to);
        return { type: 'range', ...range };
    }
    throw badRequest(
        `\`where.${field}\` takes a value, a list of values, \`{ all }\` or \`{ from, to }\``,
    );
};

/** Unix seconds a date stands for: its first one, or with `end` its last. */
const readTime = (field: string, value: Scalar, end: boolean): number => {
    if (Number.isSafeInteger(value)) return value as number;
    if (typeof value === 'string') {
        const wholeDay = isCalendarDate(value);
        const isTime =
            DATE_TIME.test(value) && isCalendarDate(value.slice(0, 10));
        const ms = wholeDay || isTime ? Date.parse(value) : Number.NaN;
        if (!Number.isNaN(ms))
            return (
                Math.floor(ms / 1000) + (wholeDay && end ? DAY_SECONDS - 1 : 0)
            );
    }
    throw badRequest(
        `\`where.${field}\` takes a Unix time in whole seconds or an ISO 8601 date`,
    );
};

const readSize = (field: string, value: Scalar): number => {
    if (Number.isSafeInteger(value)) return value as number;
    throw badRequest(`\`where.${field}\` takes whole numbers`);
};

const columnHolds = (
    column: SearchColumn,
    type: 'anyOf' | 'allOf',
    values: Array<string | number>,
): SearchCondition[] =>
    type === 'anyOf'
        ? [{ type: 'columnIn', column, values }]
        : // A file has one of each, so no file has two different ones.
          [...new Set(values)]
              .slice(0, 2)
              .map((value) => ({ type: 'columnIs', column, value }));

/** The range asked for, if any. A day on its own is all of that day. */
const columnRange = (
    column: 'modified' | 'size',
    wanted: Wanted,
): Range | null => {
    if (wanted.type === 'range') return wanted;
    const [value, ...others] = wanted.values;
    return column === 'modified' && others.length === 0
        ? { from: value, to: value }
        : null;
};

const columnConditions = (
    column: 'modified' | 'size',
    wanted: Wanted,
): SearchCondition[] => {
    const read = (value: Scalar, end: boolean) =>
        column === 'modified'
            ? readTime(column, value, end)
            : readSize(column, value);
    const range = columnRange(column, wanted);
    if (range) {
        const { from, to } = range;
        return [
            {
                type: 'columnRange',
                column,
                ...(from !== undefined ? { from: read(from, false) } : {}),
                ...(to !== undefined ? { to: read(to, true) } : {}),
            },
        ];
    }
    const { type, values } = wanted as Exclude<Wanted, { type: 'range' }>;
    return columnHolds(
        column,
        type,
        values.map((value) => read(value, false)),
    );
};

const nameConditions = (wanted: Wanted): SearchCondition[] => {
    if (wanted.type === 'range')
        throw badRequest('`where.name` takes no range');
    return columnHolds(
        'name_key',
        wanted.type,
        wanted.values.map((value) => nameKey(String(value))),
    );
};

const termConditions = (field: string, wanted: Wanted): SearchCondition[] => {
    if (wanted.type === 'range') {
        const range = termRange(wanted.from, wanted.to);
        if (!range)
            throw badRequest(
                `\`where.${field}\` takes a range of two numbers, or two dates such as \`2018\`, \`2018-06\` or \`2018-06-01\``,
            );
        return [{ type: 'range', field, ...range }];
    }
    const values = [...new Set(wanted.values.map(termValue))];
    return [
        { type: values.length === 1 ? 'anyOf' : wanted.type, field, values },
    ];
};

const readFilter = (field: string, value: unknown): SearchFilter => {
    if (!FIELD_NAME.test(field))
        throw badRequest('`where` names a field that cannot exist');
    if (field === 'isDir') {
        if (typeof value !== 'boolean')
            throw badRequest('`where.isDir` takes true or false');
        return {
            field,
            pick: true,
            conditions: [
                { type: 'columnIs', column: 'is_dir', value: value ? 1 : 0 },
            ],
        };
    }
    const wanted = readWanted(field, value);
    return {
        field,
        pick: wanted.type === 'anyOf',
        conditions:
            field === 'modified' || field === 'size'
                ? columnConditions(field, wanted)
                : field === 'name'
                  ? nameConditions(wanted)
                  : termConditions(field, wanted),
    };
};

const countValues = (wanted: unknown): number => {
    const list = isRecord(wanted) ? wanted.all : wanted;
    return Array.isArray(list) ? list.length : 1;
};

const readFilters = (where: unknown): SearchFilter[] => {
    if (!given(where)) return [];
    if (!isRecord(where)) throw badRequest('`where` must be an object');
    const entries = Object.entries(where).filter(([, value]) => given(value));
    if (entries.length > MAX_FILTERS)
        throw badRequest(`\`where\` takes at most ${MAX_FILTERS} fields`);
    const count = entries.reduce(
        (sum, [, value]) => sum + countValues(value),
        0,
    );
    if (count > MAX_ALL_FILTER_VALUES)
        throw badRequest(
            `\`where\` takes at most ${MAX_ALL_FILTER_VALUES} values in all`,
        );
    return entries.map(([field, value]) => readFilter(field, value));
};

// -- The rest ---------------------------------------------------------

/**
 * The first `MAX_WORDS` different words of a query, less those another one
 * already asks for.
 */
const readWords = (query: string): string[] => {
    const words = [...new Set(splitWords(query))].slice(0, MAX_WORDS);
    // What starts `vocation` need not start the word that has it inside.
    const implies = (other: string, word: string) =>
        matchesInside(word)
            ? other.includes(word)
            : other.startsWith(word) && !matchesInside(other);
    return words.filter(
        (word) =>
            !words.some((other) => other !== word && implies(other, word)),
    );
};

const readQuery = (body: Record<string, unknown>): string => {
    const query = body.query ?? body.text ?? '';
    if (typeof query !== 'string' || query.length > MAX_QUERY_LENGTH)
        throw badRequest(
            `\`query\` must be text of up to ${MAX_QUERY_LENGTH} characters`,
        );
    return query.trim();
};

const readPath = (value: unknown): string | undefined => {
    if (!given(value)) return undefined;
    if (typeof value === 'string' && value.trim() !== '') return value;
    throw badRequest('`path` must be the path of a folder');
};

const readChoice = <T extends string>(
    name: string,
    value: unknown,
    choices: readonly T[],
    fallback: T,
): T => {
    if (!given(value)) return fallback;
    const choice = choices.find((item) => item === value);
    if (choice) return choice;
    throw badRequest(`\`${name}\` must be one of ${choices.join(', ')}`);
};

const readFlag = (name: string, value: unknown): boolean => {
    if (!given(value)) return false;
    if (typeof value === 'boolean') return value;
    throw badRequest(`\`${name}\` must be true or false`);
};

const readFields = (value: unknown): string[] | undefined => {
    if (!given(value)) return undefined;
    const wrong = () =>
        badRequest(
            `\`fields\` takes up to ${MAX_COUNTED_FIELDS} metadata fields, or \`kind\``,
        );
    if (!Array.isArray(value)) throw wrong();
    const fields = [...new Set<unknown>(value)];
    if (fields.length > MAX_COUNTED_FIELDS) throw wrong();
    return fields.map((field) => {
        if (
            typeof field !== 'string' ||
            !FIELD_NAME.test(field) ||
            isFileProperty(field)
        )
            throw wrong();
        return field;
    });
};

const readPrefix = (name: string, value: unknown): string | undefined => {
    if (!given(value)) return undefined;
    if (typeof value === 'string' && value.length <= MAX_PREFIX_LENGTH)
        return value;
    throw badRequest(
        `\`${name}\` must be text of up to ${MAX_PREFIX_LENGTH} characters`,
    );
};

const readLimit = (value: unknown): number => {
    if (!given(value)) return DEFAULT_LIMIT;
    const limit = typeof value === 'number' ? Math.floor(value) : Number.NaN;
    if (!(limit > 0)) throw badRequest('`limit` must be a positive number');
    return Math.min(limit, MAX_LIMIT);
};

/** What searches and counts are asked alike. */
const readSearch = (
    body: Record<string, unknown>,
    { needsQuery = true } = {},
): FileSearchQuery => {
    const query = readQuery(body);
    const path = readPath(body.path);
    if (needsQuery && query === '' && path === undefined && !given(body.where))
        throw badRequest('Missing `query`');
    const words = readWords(query);
    return {
        ...(path !== undefined ? { path } : {}),
        words,
        filters: readFilters(body.where),
        matchesNothing: query !== '' && words.length === 0,
    };
};

/** Read the body of a `/fs/search` request `isFileSearchRequest` took. */
export const parseFileSearchRequest = (
    body: Record<string, unknown>,
): FileSearchRequest => {
    const search = readSearch(body);
    const sortBy = readChoice('sortBy', body.sortBy, SORT_FIELDS, 'modified');
    if (given(body.cursor) && typeof body.cursor !== 'string')
        throw badRequest('invalid cursor');
    return {
        ...search,
        sortBy,
        sortOrder: readChoice(
            'sortOrder',
            body.sortOrder,
            SORT_ORDERS,
            sortBy === 'name' ? 'asc' : 'desc',
        ),
        limit: readLimit(body.limit),
        ...(typeof body.cursor === 'string' && body.cursor.trim() !== ''
            ? { cursor: body.cursor }
            : {}),
        includeTotal: readFlag('includeTotal', body.includeTotal),
        customMetadata: readFlag('customMetadata', body.customMetadata),
    };
};

/** Read the body of a `/fs/search/counts` request. */
export const parseFileSearchCountsRequest = (
    body: Record<string, unknown>,
): FileSearchCountsRequest => {
    const fields = readFields(body.fields);
    const fieldPrefix = readPrefix('fieldPrefix', body.fieldPrefix);
    const valuePrefix = readPrefix('valuePrefix', body.valuePrefix);
    if (fieldPrefix !== undefined && (fields || valuePrefix !== undefined))
        throw badRequest(
            '`fieldPrefix` goes without `fields` and `valuePrefix`',
        );
    if (valuePrefix !== undefined && !fields?.length)
        throw badRequest('`valuePrefix` needs `fields`');
    const hasPrefix = (fieldPrefix ?? valuePrefix) !== undefined;
    return {
        ...readSearch(body, { needsQuery: !hasPrefix }),
        ...(fields ? { fields } : {}),
        ...(fieldPrefix !== undefined ? { fieldPrefix } : {}),
        ...(valuePrefix !== undefined ? { valuePrefix } : {}),
    };
};
