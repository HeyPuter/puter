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

import type { Response } from 'express';

// Content types a browser opens as a document, running the scripts in it, even
// when declared honestly: HTML, and XML of any kind, SVG included.
const ACTIVE_DOCUMENT_TYPE =
    /^(?:text\/(?:html|xml|xsl)|application\/xml|multipart\/.*|.*\+xml)$/i;
// One `type/subtype` with parameters. Given anything else, a browser may settle
// on a type other than the one read here.
const SINGLE_CONTENT_TYPE = /^([\w.+-]+\/[\w.+-]+)\s*(?:;[^,]*)?$/;

/** Whether a browser could run what a response of this type holds. */
export const isActiveDocument = (contentType: string): boolean => {
    const type = SINGLE_CONTENT_TYPE.exec(contentType.trim())?.[1];
    return !type || ACTIVE_DOCUMENT_TYPE.test(type);
};

/** Keeps a document from running anything with the serving origin. */
export const INLINE_SANDBOX_CSP = "default-src 'none'; sandbox;";

/**
 * For file-serving endpoints that echo an uploader-controlled content type
 * inline: when a browser could execute the response as a document, apply the
 * same sandbox CSP used for app icons so embedded scripts can't run with the
 * serving origin. No-op for inert types (images, audio, octet-stream), so
 * `<img>`/download/range consumers are unaffected.
 *
 * Returns true if the sandbox header was applied (useful for tests/logging).
 */
export function applyInlineContentSecurity(
    res: Response,
    contentType: string | null | undefined,
): boolean {
    if (contentType && isActiveDocument(contentType)) {
        res.setHeader('Content-Security-Policy', INLINE_SANDBOX_CSP);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return true;
    }
    return false;
}
