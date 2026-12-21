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

export const MAX_THUMBNAIL_BYTES = 256 * 1024;

/** Whether an inline `data:` thumbnail decodes to more than the stored limit. */
export const isOversizedThumbnail = (thumbnail: string): boolean => {
    if (!thumbnail.startsWith('data:')) return false;
    const base64 = thumbnail.slice(thumbnail.indexOf(',') + 1);
    const padding = /={0,2}$/.exec(base64)![0].length;
    return Math.floor((base64.length * 3) / 4) - padding > MAX_THUMBNAIL_BYTES;
};
