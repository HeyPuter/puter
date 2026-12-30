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

import path from '../../../lib/path.js';
import update_title_based_on_uploads from '../../../helpers/updateTitleBasedOnUploads.js';
import { createUploadThumbnailGenerator } from '../../../services/uploadThumbnails/index.js';
import UIWindowProgress from '../../UIWindowProgress.js';
import UIDashboardDialog from '../UIDashboardDialog.js';
import { t } from './dom.js';
import { errorText } from './errors.js';
import { listAgain, showChangedFile } from './fileChanged.js';
import { keepsVersions } from './libraryClient.js';

/** Extensions of the same kind of file. */
const SAME_TYPE = [['jpg', 'jpeg'], ['tif', 'tiff'], ['htm', 'html'], ['md', 'markdown'], ['mpg', 'mpeg']];

const extensionsLike = (name) => {
    const extension = path.extname(name).slice(1).toLowerCase();
    if ( ! extension ) return [];
    return SAME_TYPE.find(group => group.includes(extension)) ?? [extension];
};

/** @returns {Promise<File|null>} */
const pickFile = (name) => new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = extensionsLike(name).map(extension => `.${extension}`).join(',');
    input.hidden = true;
    const done = (file) => {
        input.remove();
        resolve(file);
    };
    input.addEventListener('change', () => done(input.files[0] ?? null));
    input.addEventListener('cancel', () => done(null));
    document.body.append(input);
    input.click();
});

/** Asks before a file gets contents its name doesn't fit. */
const confirmOtherType = (item, file, $container) => UIDashboardDialog({
    message: i18n('library_replace_other_type', { file: file.name, name: item.name }),
    tone: 'warning',
    buttons: [
        { label: t('cancel'), value: false, type: 'quiet' },
        { label: t('library_replace'), value: true, type: 'primary' },
    ],
    $container,
});

/**
 * Lets the user pick a file whose contents take the place of an item's. The
 * item keeps its name, and what it said before is kept as a version.
 *
 * @param {{ uid: string, path: string, name: string }} item
 * @param {{ $container?: jQuery }} [options]
 * @returns {Promise<void>}
 */
export const replaceFile = async (item, { $container } = {}) => {
    const file = await pickFile(item.name);
    if ( ! file ) return;
    const expected = extensionsLike(item.name);
    if ( expected.length > 0 && ! expected.some(extension => extensionsLike(file.name).includes(extension)) ) {
        if ( await confirmOtherType(item, file, $container) !== true ) return;
    }

    const currentEntry = () => puter.fs.stat({ uid: item.uid, consistency: 'strong' });
    let id = null;
    let progress = Promise.resolve(null);
    let cancelled = false;
    let target;
    try {
        if ( ! await keepsVersions(item.uid) ) throw { code: 'versions_unavailable' };
        // Found by uid: writing to a path the file has left would make a new one.
        target = (await currentEntry()).path;
        await puter.fs.write(target, file, {
            expectedUid: item.uid,
            overwrite: true,
            dedupeName: false,
            generateThumbnails: true,
            thumbnailGenerator: createUploadThumbnailGenerator(),
            init: (operationId, xhr) => {
                id = operationId;
                window.active_uploads[id] = 0;
                progress = UIWindowProgress({
                    operation_id: id,
                    show_progress: true,
                    on_cancel: () => {
                        cancelled = true;
                        xhr.abort();
                    },
                });
            },
            start: async () => (await progress)?.set_status(i18n('uploading')),
            progress: async (_operationId, percent) => {
                window.active_uploads[id] = percent;
                if ( document.visibilityState !== 'visible' ) update_title_based_on_uploads();
                (await progress)?.set_progress(percent);
            },
        });
        (await progress)?.close();
    } catch ( err ) {
        if ( cancelled ) return;
        const opened = await progress;
        const message = errorText(err);
        if ( opened ) opened.show_error(t('library_replace_failed'), message);
        else await UIDashboardDialog({ message: window.html_encode(message), tone: 'error', $container });
        return;
    } finally {
        if ( id !== null ) delete window.active_uploads[id];
    }

    let entry;
    try {
        entry = await currentEntry();
    } catch {
        // The file is replaced all the same.
        listAgain(target);
        return;
    }
    showChangedFile(entry);
};
