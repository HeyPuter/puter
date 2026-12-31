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
import { isTrashedPath } from '../../util/hostedAppBacking.js';
import {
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

/** The folder an `fs:<uid>:link` grant names, or null for any other. */
export const linkGrantFolder = (permission: string): string | null => {
    const parsed = parseFsUidPermission(permission);
    return parsed?.mode === FS_LINK_MODE ? parsed.uid : null;
};

interface AppLinkStores {
    app: Pick<AppStore, 'getByUid' | 'getByUids'>;
    fsEntry: Pick<FSEntryStore, 'getAncestors'>;
    permission: Pick<PermissionStore, 'readUserAppPerms'>;
}

/**
 * Whether `appUid` may have link shares on what `ownerId` keeps at `path`: the
 * owner granted it that folder or one above, and still owns the one granted.
 * Asked when a link is made and again on each use, so every read is cached.
 */
export const appMayLinkAt = async (
    stores: AppLinkStores,
    appUid: string,
    { ownerId, path }: { ownerId: number; path: string },
): Promise<boolean> => {
    if (isTrashedPath(path)) return false;
    const [app, nodes] = await Promise.all([
        stores.app.getByUid(appUid),
        stores.fsEntry.getAncestors(path),
    ]);
    if (typeof app?.id !== 'number') return false;
    const [grants, closed] = await Promise.all([
        stores.permission.readUserAppPerms(
            ownerId,
            app.id,
            nodes
                .filter((node) => node.isDir && node.userId === ownerId)
                .map((node) => fsEntryPermission(node.uuid, FS_LINK_MODE)),
        ),
        closedAppDataOwners(
            stores.app,
            nodes.map((node) => node.path),
            app.uid,
        ),
    ]);
    return grants.length > 0 && closed.size === 0;
};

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
