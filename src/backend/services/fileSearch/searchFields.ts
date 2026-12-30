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

import type {
    SearchFieldUse,
    SearchFieldValue,
} from '../../stores/fileSearch/FileSearchQueryStore.js';
import type { MetadataFieldType } from '../../stores/fileMetadata/types.js';
import { STANDARD_FIELDS } from '../fileMetadata/standardFields.js';
import { termType } from './normalise.js';

export type SearchFieldType = 'number' | 'date' | 'boolean' | 'list' | 'text';

/** Below this many values, any field may look like one value per file. */
const FEW_VALUES = 10;
const OWN_VALUES = 0.9;

/** The type of a standard field; people may name theirs `constructor`. */
const standardType = (field: string): MetadataFieldType | undefined =>
    Object.hasOwn(STANDARD_FIELDS, field) ? STANDARD_FIELDS[field] : undefined;

/** Whether a field holds the same type whatever its values are. */
export const isFixedType = (field: string): boolean =>
    field === 'kind' || standardType(field) !== undefined;

/**
 * What a field holds. One that mixes types is text; values that all look like
 * numbers or dates are those, however they were set.
 */
export const fieldType = (
    field: string,
    use?: SearchFieldUse,
): SearchFieldType => {
    const standard = standardType(field);
    if (standard) return standard === 'tags' ? 'list' : standard;
    if (!use) return 'text';
    // Terms of one of these types sort next to each other, so the ends tell.
    const type = termType(use.first);
    if (type !== 'text' && type === termType(use.last)) {
        if (type !== 'boolean' || use.different <= 2) return type;
    }
    return use.values > use.files ? 'list' : 'text';
};

/** What `values` say of the use of a field that few matches have. */
export const useOfValues = (
    field: string,
    values: SearchFieldValue[],
): SearchFieldUse | undefined => {
    const terms = values.map(({ term }) => term).sort();
    return terms.length === 0
        ? undefined
        : {
              field,
              files: terms.length,
              values: terms.length,
              different: terms.length,
              first: terms[0]!,
              last: terms[terms.length - 1]!,
          };
};

/**
 * Whether nearly every file has a value of its own, such as a title or an ID. A
 * day to a file is still worth a range of them.
 */
const isOwnValue = (use: SearchFieldUse): boolean =>
    use.values >= FEW_VALUES &&
    use.different >= use.values * OWN_VALUES &&
    fieldType(use.field, use) !== 'date';

/** Standard fields that cameras fill in on every photo come after the rest. */
const isFilledIn = (field: string): boolean =>
    field !== 'tags' && standardType(field) !== undefined;

/**
 * The fields worth filtering some matches by, less those with a value of its
 * own for nearly every file. Tags and fields people made come first, then the
 * standard ones, each by use. `everywhere` is the use in all that was searched,
 * which few matches say little about.
 */
export const fieldsToOffer = (
    matches: SearchFieldUse[],
    everywhere: SearchFieldUse[],
): string[] => {
    const overall = new Map(everywhere.map((use) => [use.field, use]));
    return matches
        .filter((use) => {
            const other = overall.get(use.field);
            return !isOwnValue(
                other && other.values > use.values ? other : use,
            );
        })
        .map((use) => use.field)
        .sort(
            (a, b) =>
                Number(b === 'kind') - Number(a === 'kind') ||
                Number(isFilledIn(a)) - Number(isFilledIn(b)),
        );
};
