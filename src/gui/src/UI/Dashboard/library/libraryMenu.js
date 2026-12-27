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

import { shared_root_for } from '../../../helpers/sharedAccess.js';
import { is_owned_by_me } from '../../../helpers/pathOwner.js';
import UIItemPropertiesModal from '../UIItemPropertiesModal.js';
import { canWrite } from './access.js';
import { itemOfRow, t } from './dom.js';
import { keepsVersions, libraryEnabled } from './libraryClient.js';
import { replaceFile } from './replaceFile.js';
import UIBulkEditModal from './UIBulkEditModal.js';

/** Our own labels are plain text; a menu takes HTML. */
const label = (key) => window.html_encode(t(key));

/** Puts items at the end of Download's group, or at the end without one. */
const insertAfterDownload = (items, added) => {
    if ( added.length === 0 ) return;
    const download = items.findIndex(item => item?.html === i18n('download'));
    const end = items.indexOf('-', download + 1);
    items.splice(download === -1 || end === -1 ? items.length : end, 0, ...added);
};

/** Opens the details of one item, or the dialog that changes several. */
const editDetails = (tab, items) => {
    const onChanged = () => tab.librarySearch?.refreshSoon();
    if ( items.length > 1 ) {
        UIBulkEditModal({ items, $container: tab.$el_window, onChanged });
        return;
    }
    const [{ name, path, uid }] = items;
    UIItemPropertiesModal({ name, path, uid, tab: 'details', $container: tab.$el_window, onDetailsChanged: onChanged });
};

/** How long a menu waits to know whether a file can be replaced. */
const MENU_WAIT_MS = 600;

/** "Replace…", disabled where the old contents would be lost. */
const replaceItem = async (tab, item) => {
    let kept = true;
    try {
        // Replacing asks again, so a late answer only costs the reason here.
        kept = await Promise.race([
            keepsVersions(item.uid),
            new Promise(resolve => setTimeout(resolve, MENU_WAIT_MS, true)),
        ]);
    } catch { /* Not known */ }
    return {
        html: label('library_replace_ellipsis') + (kept ? '' : `<span class="library-menu-reason">${label('library_no_versions_kept')}</span>`),
        disabled: ! kept,
        onClick: () => {
            if ( kept ) replaceFile(item, { $container: tab.$el_window });
        },
    };
};

/**
 * Adds the file library's actions to a file's or folder's menu, beside
 * Download.
 *
 * @param {Array<Object|'-'>} items - The menu, changed in place
 * @param {{ tab: Object, row: HTMLElement, fsentry: Object }} target
 */
export const addLibraryItems = async (items, { tab, row, fsentry }) => {
    const added = [];
    const item = itemOfRow(row);
    if ( tab.librarySearch?.active ) {
        added.push({
            html: label('library_show_in_folder'),
            onClick: () => tab.librarySearch.showInFolder(fsentry),
        });
    }
    const replaces = libraryEnabled('versions') && ! item.isDir;
    if ( (replaces || libraryEnabled('metadata')) && await canWrite(item.path) ) {
        if ( replaces ) added.push(await replaceItem(tab, item));
        if ( libraryEnabled('metadata') ) {
            added.push({ html: label('library_edit_details'), onClick: () => editDetails(tab, [item]) });
        }
    }
    insertAfterDownload(items, added);
};

/** Adds "Edit details" to the menu of the folder on screen. */
export const addFolderItems = (items, { tab, path, name }) => {
    if ( ! libraryEnabled('metadata') ) return;
    if ( ! is_owned_by_me(path) && ! ['write', 'manage'].includes(shared_root_for(path)?.mode) ) return;
    items.push({ html: label('library_edit_details'), onClick: () => editDetails(tab, [{ path, name }]) });
};

const allWritable = async (items) =>
    items.length > 0 && (await Promise.all(items.map(({ path }) => canWrite(path)))).every(Boolean);

/** Adds "Edit details" to the menu of several selected items. */
export const addSelectionItems = async (items, { tab, rows }) => {
    if ( ! libraryEnabled('metadata') ) return;
    const selection = Array.from(rows, itemOfRow);
    if ( ! await allWritable(selection) ) return;
    insertAfterDownload(items, [{ html: label('library_edit_details'), onClick: () => editDetails(tab, selection) }]);
};

/**
 * @param {Object} tab
 * @param {Iterable<HTMLElement>} rows
 * @returns {() => boolean} Whether these files are the ones selected
 */
export const isStillSelected = (tab, rows) => {
    // A refresh replaces the rows and keeps the selection by uid, and what the
    // menu does goes by path.
    const keyOf = row => `${row.getAttribute('data-uid')} ${row.getAttribute('data-path')}`;
    const keys = new Set(Array.from(rows, keyOf));
    return () => {
        const selected = Array.from(tab.$el_window[0].querySelectorAll('.files-tab .row.selected'), keyOf);
        return selected.length === keys.size && selected.every(key => keys.has(key));
    };
};

/**
 * Keeps the menu of several files to those it is for: its actions do nothing
 * once others are selected, and there is none if that is so by now.
 *
 * @param {Array<Object|'-'>} items
 * @param {{ tab: Object, rows: Iterable<HTMLElement> }} target
 * @returns {Array<Object|'-'>|null}
 */
export const keepToSelection = (items, { tab, rows }) => {
    const isSelected = isStillSelected(tab, rows);
    if ( ! isSelected() ) return null;
    return items.map(item => (item.onClick ? {
        ...item,
        onClick: () => (isSelected() ? item.onClick() : undefined),
    } : item));
};

const EDIT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17z"/><path d="M14 7l3 3"/></svg>';

/**
 * Shows "Edit details" in the bar for selected items while the whole
 * selection can be changed.
 *
 * @param {Object} tab
 * @param {HTMLElement[]} rows
 */
export const updateSelectionBar = async (tab, rows) => {
    if ( ! libraryEnabled('metadata') ) return;
    const bar = tab.$el_window[0].querySelector('.files-selection-actions');
    let button = bar.querySelector('.library-details-btn');
    if ( ! button ) {
        button = document.createElement('button');
        button.className = 'selection-action-btn library-details-btn';
        button.title = t('library_edit_details');
        button.innerHTML = `${EDIT_ICON}<span>${label('library_edit_details')}</span>`;
        button.addEventListener('click', () => editDetails(tab, Array.from(tab.$el_window[0].querySelectorAll('.files-tab .row.selected'), itemOfRow)));
        bar.querySelector('.share-btn').before(button);
    }
    button.style.display = 'none';
    const token = tab.libraryBarToken = {};
    const writable = await allWritable(rows.map(itemOfRow));
    // A selection made since has its own answer coming.
    if ( tab.libraryBarToken === token ) button.style.display = writable ? '' : 'none';
};
