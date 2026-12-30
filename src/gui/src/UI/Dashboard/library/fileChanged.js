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

import forget_parent_listing from '../../../helpers/forgetParentListing.js';

/**
 * Shows a file's new contents wherever the old ones are on screen: its row,
 * thumbnail and open preview. The server's own announcement skips the tab
 * that made the change.
 *
 * @param {{ uid: string, path: string, size?: number, modified?: number, type?: string, thumbnail?: string|null }} entry
 */
export const showChangedFile = (entry) => {
    forget_parent_listing(entry.path);
    const tab = window.dashboard_object;
    const $rows = $('.item').filter((_, row) => row.getAttribute('data-uid') === entry.uid).not('.file-picker .item');
    if ( $rows.length > 0 ) {
        // Name and path stay as the row has them; a shared item's differ.
        const { uid, size, modified, type, thumbnail = null } = entry;
        window.UIDashboardFileItemUpdate?.($rows, { uid, size, modified, type, thumbnail });
        if ( tab?.previewOpen && tab.previewCurrentUid === uid ) tab.showImagePreview($rows.first());
    }
    // The folder behind the results has the old contents too.
    tab?.librarySearch?.holdsChange();
    tab?.librarySearch?.refreshSoon();
};

/**
 * Lists the folder on screen and the search results again, after a change to a
 * file that can't be read back.
 *
 * @param {string} path
 */
export const listAgain = (path) => {
    forget_parent_listing(path);
    const tab = window.dashboard_object;
    tab?.refreshKeepingSelection({ skipNavHistory: true, skipUrlUpdate: true });
    tab?.librarySearch?.refreshSoon();
};
