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

import type { IncomingHttpHeaders } from 'node:http';

interface EntityTag {
    weak: boolean;
    opaque: string;
}

type EntityTagList = '*' | EntityTag[];

const ENTITY_TAG = /(W\/)?("[^"]*")/g;

function parseEntityTagList(header: string): EntityTagList {
    if (header.trim() === '*') return '*';
    return [...header.matchAll(ENTITY_TAG)].map(([, weak, opaque]) => ({
        weak: weak !== undefined,
        opaque: opaque!,
    }));
}

function anyMatches(
    list: EntityTagList,
    targetEtag: string | null,
    strong: boolean,
): boolean {
    if (targetEtag === null) return false;
    if (list === '*') return true;
    return list.some(
        (tag) => tag.opaque === targetEtag && !(strong && tag.weak),
    );
}

/** Steps 1 and 3 of https://www.rfc-editor.org/rfc/rfc9110#section-13.2.2. */
export function preconditionsHold(
    headers: Pick<IncomingHttpHeaders, 'if-match' | 'if-none-match'>,
    targetEtag: string | null,
): boolean {
    const ifMatch = headers['if-match'];
    if (
        ifMatch !== undefined &&
        !anyMatches(parseEntityTagList(ifMatch), targetEtag, true)
    ) {
        return false;
    }
    const ifNoneMatch = headers['if-none-match'];
    return (
        ifNoneMatch === undefined ||
        !anyMatches(parseEntityTagList(ifNoneMatch), targetEtag, false)
    );
}
