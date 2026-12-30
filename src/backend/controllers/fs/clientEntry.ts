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

import type { Actor } from '../../core/actor.js';
import { maskEntryPath } from '../../services/fs/sharePathMask.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { ClientFSEntry } from './requestTypes.js';

/**
 * Strip backend-internal fields before returning an entry to a client. Storage
 * location (bucket/region), the owner's numeric id, and the capability-token
 * columns are never used by clients and must not leak to callers who only hold
 * `see`/`list` on the entry — a share recipient, or (with public folders
 * enabled) any authenticated user. The legacy read path already curates its
 * output; this does the same for the v2 routes.
 *
 * `parentUid` is `entry.parentUid` unless `parentUidOverride` is passed (even
 * as `null`) — callers reading a scoped access token's home pass the result of
 * `clientParentUid` to hide it there.
 */
export function toClientEntry(
    entry: FSEntry,
    isShared?: boolean | null,
    parentUidOverride?: string | null,
): ClientFSEntry {
    // Allowlist, not a denylist: a denylist silently ships every column
    // added to `fsentries` later. Omits the numeric primary keys (`id`,
    // `parentId`, `associatedAppId`), the storage columns, the owning
    // `userId`, and the `publicToken`/`fileRequestToken` capability tokens.
    //
    // Tolerant of partially-hydrated entries: write/mkdir paths return a
    // freshly-built entry that hasn't been through a subdomain join.
    const subdomains = entry.subdomains ?? [];
    return {
        uuid: entry.uuid,
        uid: entry.uid ?? entry.uuid,
        parentUid:
            parentUidOverride !== undefined
                ? parentUidOverride
                : (entry.parentUid ?? null),
        path: maskEntryPath(entry),
        name: entry.name,
        isDir: entry.isDir,
        isShortcut: entry.isShortcut,
        shortcutTo: entry.shortcutTo ?? null,
        isSymlink: entry.isSymlink,
        symlinkPath: entry.symlinkPath ?? null,
        isPublic: entry.isPublic ?? null,
        immutable: entry.immutable,
        metadata: entry.metadata ?? null,
        modified: entry.modified,
        created: entry.created ?? null,
        accessed: entry.accessed ?? null,
        size: entry.size ?? null,
        layout: entry.layout ?? null,
        subdomains,
        workers: entry.workers ?? [],
        hasWebsite: entry.hasWebsite ?? subdomains.length > 0,
        suggestedApps: entry.suggestedApps ?? [],
        // Read paths pass a value; write responses leave it off entirely.
        ...(isShared === undefined ? {} : { isShared }),
    };
}

const toStorageCapacity = (value: unknown): number | undefined => {
    const capacity = Number(value);
    return Number.isFinite(capacity) && capacity >= 0 ? capacity : undefined;
};

/** The larger storage allowance set on the caller's own account, if any is. */
export const storageAllowanceMaxOf = (
    actor: Actor | undefined,
): number | undefined => {
    // free_storage / actual_free_storage are user-row fields not on
    // the ActorUser type. Access via the escape hatch until a proper
    // storage-quota mechanism is in place.
    const user = actor?.user as Record<string, unknown> | undefined;
    const candidates = [
        toStorageCapacity(user?.free_storage),
        toStorageCapacity(user?.actual_free_storage),
    ].filter((candidate): candidate is number => candidate !== undefined);
    return candidates.length === 0 ? undefined : Math.max(...candidates);
};
