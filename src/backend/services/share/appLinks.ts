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

import { isPlainUserActor, viaWorkerOf, type Actor } from '../../core/actor.js';
import { HttpError } from '../../core/http/HttpError.js';
import type { AppStore } from '../../stores/app/AppStore.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { FSEntryStore } from '../../stores/fs/FSEntryStore.js';
import type { PermissionStore } from '../../stores/permission/PermissionStore.js';
import { runWithConcurrencyLimit } from '../../util/concurrency.js';
import { isTrashedPath } from '../../util/hostedAppBacking.js';
import {
    appDataOwnerOf,
    closedAppDataOwners,
    isAppDataParent,
} from '../permission/appDataScopes.js';
import {
    FS_LINK_MODE,
    fsEntryPermission,
    parseFsUidPermission,
} from '../permission/fsPathPermission.js';

/**
 * The rules of an "anyone with the link" share an app makes: which folders a
 * user may let it make them in, and when one it made still works.
 */

/**
 * The app recorded on a share row, when one issued it. Two spellings in the
 * wild: pending rows were written with `issuerAppUid` before the keys were
 * unified on `issuedByApp`, and claiming carries `data` forward verbatim.
 */
export const issuedByApp = (row: { data?: unknown }): string | null => {
    const data = row.data as {
        issuedByApp?: unknown;
        issuerAppUid?: unknown;
    } | null;
    const value = data?.issuedByApp ?? data?.issuerAppUid;
    return typeof value === 'string' && value !== '' ? value : null;
};

/** The granted folder an app's link was made under, or null. */
export const linkFolderOf = (row: { data?: unknown }): string | null => {
    const value = (row.data as { linkFolder?: unknown } | null)?.linkFolder;
    return typeof value === 'string' ? value : null;
};

/** The folder an `fs:<uid>:link` grant names, or null for any other. */
export const linkGrantFolder = (permission: string): string | null => {
    const parsed = parseFsUidPermission(permission);
    return parsed?.mode === FS_LINK_MODE ? parsed.uid : null;
};

interface AppLinkStores {
    app: Pick<AppStore, 'getByUids'>;
    fsEntry: Pick<FSEntryStore, 'getAncestorsByPaths'>;
    permission: Pick<PermissionStore, 'readUserAppPerms'>;
}

/** Where an app has a link share, or asks for one. */
export interface AppLinkPlace {
    appUid: string;
    ownerId: number;
    path: string;
}

/** Which of these folders the owner granted the app, wherever they are now. */
export const grantedLinkFolders = async (
    { permission }: Pick<AppLinkStores, 'permission'>,
    ownerId: number,
    appId: number,
    folderUids: string[],
    opts: { primary?: boolean } = {},
): Promise<Set<string>> => {
    const rows = await permission.readUserAppPerms(
        ownerId,
        appId,
        folderUids.map((uid) => fsEntryPermission(uid, FS_LINK_MODE)),
        opts,
    );
    return new Set(
        rows.flatMap(
            (r): string | string[] => linkGrantFolder(r.permission) ?? [],
        ),
    );
};

/** Grant reads in flight at once, one per app and owner. */
const GRANT_READ_CONCURRENCY = 8;

/**
 * For each place, the nearest folder the owner granted the app and still owns,
 * or null where the app may have no link shares. Asked when a link is made and
 * again on each use, so every read is cached. `primary` reads folders and
 * grants past the cache and the replica, for deciding what to delete.
 */
export const appLinkFolders = async (
    stores: AppLinkStores,
    places: AppLinkPlace[],
    { primary = false }: { primary?: boolean } = {},
): Promise<(string | null)[]> => {
    const paths = [...new Set(places.map((place) => place.path))];
    const [apps, ancestors, closed] = await Promise.all([
        stores.app.getByUids([...new Set(places.map((p) => p.appUid))]),
        stores.fsEntry.getAncestorsByPaths(paths, { primary }),
        closedAppDataOwners(stores.app, paths, ''),
    ]);
    // Nearest first, so the first one granted is the answer.
    const candidates = places.map(({ appUid, ownerId, path }) => {
        const dataOwner = appDataOwnerOf(path);
        const offLimits =
            isTrashedPath(path) ||
            (dataOwner !== null &&
                dataOwner !== appUid.toLowerCase() &&
                closed.has(dataOwner));
        return offLimits
            ? []
            : ancestors
                  .get(path)!
                  .filter((node) => node.isDir && node.userId === ownerId)
                  .map((node) => node.uuid);
    });

    const keyOf = (place: AppLinkPlace) => `${place.ownerId}:${place.appUid}`;
    const asked = new Map<string, { place: AppLinkPlace; uids: Set<string> }>();
    places.forEach((place, i) => {
        if (!apps.has(place.appUid) || candidates[i]!.length === 0) return;
        const key = keyOf(place);
        const entry = asked.get(key) ?? { place, uids: new Set() };
        for (const uid of candidates[i]!) entry.uids.add(uid);
        asked.set(key, entry);
    });
    const granted = new Map(
        await runWithConcurrencyLimit(
            [...asked],
            GRANT_READ_CONCURRENCY,
            async ([key, { place, uids }]) =>
                [
                    key,
                    await grantedLinkFolders(
                        stores,
                        place.ownerId,
                        apps.get(place.appUid)!.id,
                        [...uids],
                        { primary },
                    ),
                ] as const,
        ),
    );
    return places.map(
        (place, i) =>
            candidates[i]!.find((uid) => granted.get(keyOf(place))?.has(uid)) ??
            null,
    );
};

/** Whether the app may have link shares in one place. */
export const appMayLinkAt = async (
    stores: AppLinkStores,
    place: AppLinkPlace,
): Promise<boolean> => (await appLinkFolders(stores, [place]))[0] !== null;

/**
 * Refuses a grant of `fs:<uid>:link` unless `actor` is the folder's owner in
 * person. A home and its AppData are too wide: every app's data is below them.
 */
export const assertLinkGrantable = async (
    stores: {
        app: Pick<AppStore, 'getByUids'>;
        fsEntry: { getEntryByUuid(uuid: string): Promise<FSEntry | null> };
    },
    {
        actor,
        permission,
        appUid,
    }: { actor: Actor; permission: string; appUid: string },
): Promise<void> => {
    if (!isPlainUserActor(actor) || viaWorkerOf(actor)) {
        throw new HttpError(
            403,
            'Only you, signed in to Puter, can let an app share by link',
            { legacyCode: 'forbidden' },
        );
    }
    const folder = await stores.fsEntry.getEntryByUuid(
        linkGrantFolder(permission) ?? '',
    );
    // One answer for a folder that isn't theirs and one that isn't there.
    if (!folder || folder.userId !== actor.user.id) {
        throw new HttpError(403, `permission_denied: ${permission}`, {
            legacyCode: 'permission_denied',
        });
    }
    if (
        !folder.isDir ||
        isAppDataParent(folder) ||
        isTrashedPath(folder.path)
    ) {
        throw new HttpError(
            400,
            `Permission cannot be granted to an app: ${permission}`,
            { legacyCode: 'permission_not_grantable' },
        );
    }
    const closed = await closedAppDataOwners(stores.app, [folder.path], appUid);
    if (closed.size > 0) {
        throw new HttpError(
            403,
            'This app does not share its data with other apps',
            { legacyCode: 'forbidden' },
        );
    }
};
