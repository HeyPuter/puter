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

import { posix as pathPosix } from 'node:path';
import { HttpError } from '../../core/http/HttpError.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { FSEntryStore } from '../../stores/fs/FSEntryStore.js';

/**
 * Resolve an entry by one of several reference shapes (path, uid, id) to a
 * plain FSEntry row. Everything else (size, descendants, subdomains, shares) is
 * fetched by explicit service methods as needed.
 *
 * If a caller wants a batch resolve, do N individual calls — the repository
 * caches each result in Redis on first read.
 */

export interface NodeRef {
    /** Absolute path, e.g. '/danielsalazar/Documents/foo.txt'. */
    path?: string;
    /** UUID of the entry. Aliased as `uid` in request shapes. */
    uid?: string;
    uuid?: string;
    /** Numeric MySQL id. */
    id?: number | string;
    /** Pre-fetched entry (no-op resolution — pass-through). */
    entry?: FSEntry;
}

export interface ResolveNodeOptions {
    /**
     * Throw a 404 HttpError when nothing resolves; default `false` returns
     * null.
     */
    required?: boolean;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

export async function resolveNode(
    fsEntryStore: FSEntryStore,
    ref: NodeRef,
    options: ResolveNodeOptions = {},
): Promise<FSEntry | null> {
    if (ref.entry) return ref.entry;

    // A uid/id lookup can return a legacy row with no path when its parent
    // chain is broken. Nothing can authorize or address it, so it's a miss.
    const uuid = ref.uid ?? ref.uuid;
    if (isNonEmptyString(uuid)) {
        const entry = await fsEntryStore.getEntryByUuid(uuid);
        if (entry?.path) return entry;
        return notFoundOrNull(
            options.required,
            `Entry not found: uuid=${uuid}`,
        );
    }

    if (ref.id !== undefined && ref.id !== null && String(ref.id).length > 0) {
        const numericId = Number(ref.id);
        if (!Number.isFinite(numericId)) {
            throw new HttpError(400, 'Invalid id', {
                legacyCode: 'bad_request',
            });
        }
        const entry = await fsEntryStore.getEntryById(numericId);
        if (entry?.path) return entry;
        return notFoundOrNull(
            options.required,
            `Entry not found: id=${numericId}`,
        );
    }

    if (isNonEmptyString(ref.path)) {
        const entry = await fsEntryStore.getEntryByPath(ref.path);
        if (entry) return entry;
        return notFoundOrNull(
            options.required,
            `Entry not found: path=${ref.path}`,
        );
    }

    throw new HttpError(
        400,
        'Missing entry reference (expected one of: path, uid, id)',
        { legacyCode: 'bad_request' },
    );
}

function notFoundOrNull(required: boolean | undefined, message: string): null {
    if (required) {
        throw new HttpError(404, message, {
            legacyCode: 'subject_does_not_exist',
        });
    }
    return null;
}

/**
 * Split an absolute path into `{ parentPath, name }`. Used for operations that
 * accept "create child X of parent Y" shape (touch/mkdir/write), plus the `{
 * parent, name }` selector style (parent resolves first, then we append name to
 * parent.path).
 */
export function splitParentAndName(absolutePath: string): {
    parentPath: string;
    name: string;
} {
    const normalized = normalizeAbsolutePath(absolutePath);
    if (normalized === '/') {
        throw new HttpError(400, 'Cannot derive parent of root', {
            legacyCode: 'bad_request',
        });
    }
    const parentPath = pathPosix.dirname(normalized);
    const name = pathPosix.basename(normalized);
    return { parentPath: parentPath === '.' ? '/' : parentPath, name };
}

// The `path` column's width in characters; no stored entry has a longer path.
export const MAX_PATH_LENGTH = 4096;

/** Refuses a canonical absolute path longer than the `path` column holds. */
export function assertPathLength(path: string): string {
    if (path.length > MAX_PATH_LENGTH && [...path].length > MAX_PATH_LENGTH) {
        throw new HttpError(400, 'Path is too long', {
            legacyCode: 'bad_request',
        });
    }
    return path;
}

// The `name` column's width in characters; no stored entry has a longer name.
export const MAX_NAME_LENGTH = 767;

/** Refuses an entry name longer than the `name` column holds. */
export function assertNameLength(name: string): string {
    if (name.length > MAX_NAME_LENGTH && [...name].length > MAX_NAME_LENGTH) {
        throw new HttpError(400, 'Name is too long', {
            legacyCode: 'bad_request',
        });
    }
    return name;
}

export function assertNormalized(input: string): string {
    if (pathPosix.normalize(input) !== input) {
        throw new HttpError(400, 'Invalid path', {
            legacyCode: 'bad_request',
        });
    }
    return input;
}

export function normalizeAbsolutePath(path: string): string {
    const trimmed = typeof path === 'string' ? path.trim() : '';
    if (trimmed.length === 0) {
        throw new HttpError(400, 'Path cannot be empty', {
            legacyCode: 'bad_request',
        });
    }
    assertNormalized(trimmed);
    let normalized = trimmed;
    if (!normalized.startsWith('/')) {
        normalized = `/${normalized}`;
    }
    if (normalized.length > 1 && normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }
    return assertPathLength(normalized);
}

/**
 * Home-dir shorthand: `~` itself or a `~/`-rooted path. `~backup` is an
 * ordinary name, not a home path.
 */
export function isTildePath(path: string): boolean {
    return path === '~' || path.startsWith('~/');
}

/**
 * Expand a leading `~` (home-dir shorthand) to `/<username>`. Preserves
 * non-tilde paths as-is. Throws 400 when the path needs expansion but no
 * username was supplied. This is the one place `~` expands — every caller
 * routes through here rather than re-deriving it.
 */
export function expandTildePath(path: string, username?: string): string {
    if (typeof path !== 'string') return path;
    const trimmed = path.trim();
    if (!isTildePath(trimmed)) return path;
    if (!username) {
        throw new HttpError(400, 'Unable to resolve home path', {
            legacyCode: 'bad_request',
        });
    }
    return `/${username}${trimmed.slice(1)}`;
}

/** A child name must be exactly one path segment. */
export function assertChildName(name: string): void {
    if (typeof name !== 'string' || name.length === 0) {
        throw new HttpError(400, 'Name cannot be empty', {
            legacyCode: 'bad_request',
        });
    }
    if (name.includes('/')) {
        throw new HttpError(400, 'Name cannot contain a slash', {
            legacyCode: 'bad_request',
        });
    }
    if (name === '.' || name === '..') {
        throw new HttpError(400, 'Name cannot be `.` or `..`', {
            legacyCode: 'bad_request',
        });
    }
}

/** Build an absolute child path from a parent path + a one-segment name. */
export function joinChildPath(parentPath: string, name: string): string {
    assertChildName(name);
    const parent = normalizeAbsolutePath(parentPath);
    return parent === '/' ? `/${name}` : `${parent}/${name}`;
}

/**
 * The top-level Trash of `entry`'s own owner. Moving there is how an entry gets
 * deleted, so it goes by rights over the entry — a share recipient deleting
 * inside a shared folder has no access to the owner's Trash.
 */
export function isOwnersTrash(
    entry: { userId: number },
    destination: { userId: number; isDir: boolean; name: string; path: string },
): boolean {
    return (
        destination.userId === entry.userId &&
        destination.isDir &&
        destination.name === 'Trash' &&
        pathPosix.dirname(pathPosix.dirname(destination.path)) === '/'
    );
}
