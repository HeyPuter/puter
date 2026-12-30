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

/**
 * What core asks of image previews. An extension registers `services.previews`;
 * a server without one shows no previews.
 */

import type { FSEntry } from '../stores/fs/FSEntry.js';

export interface ImagePreview {
    /** At most 1024 px a side, without the original's metadata. */
    body: Buffer;
    contentType: 'image/webp';
    /** Changes with the file's contents. Quoted, ready for an `ETag` header. */
    etag: string;
}

export interface PreviewServiceContract {
    /**
     * A preview of the image `entry` holds now, drawn on first use. Null when
     * there is none to show: not an image, damaged, over the size limits, or
     * previews are off for its owner. Throws a 503 when too many are waiting to
     * be drawn. The caller has already checked that the reader may see it.
     */
    getPreview(entry: FSEntry): Promise<ImagePreview | null>;
}
