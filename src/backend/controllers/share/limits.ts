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

import type { Request } from 'express';
import { createHash } from 'node:crypto';
import type { RouteOptions, RouteRateLimit } from '../../core/http/types';
import { parsePublicLinkToken } from '../../util/publicLinkToken.js';

// Shared like `fs/limits.ts` is shared: the scope only ties counters
// together if every caller passes the same spec.

/**
 * Two windows: a burst ceiling, and a daily one so a slow drip can't add up to
 * a mail-merge. Neither bounds _shares_ — one request carries many — which is
 * what `ShareService`'s per-day quota is for.
 */
export const SHARE_LIMIT: RouteRateLimit[] = [
    { scope: 'share:mutate', limit: 60, window: 60_000, key: 'user' },
    {
        scope: 'share:mutate-daily',
        limit: 500,
        window: 24 * 60 * 60_000,
        key: 'user',
    },
];

/**
 * One bucket for every share-listing read. The `/share` routes gate on it, and
 * `stat` charges it imperatively when `return_shares` asks for the same listing
 * work — otherwise the flag runs share listings under `fs:stat`'s far more
 * generous budget.
 */
export const SHARE_LIST_LIMIT: RouteRateLimit = {
    scope: 'share:list',
    limit: 600,
    window: 60_000,
    key: 'user',
};

/**
 * Per link, never per visitor: a whole office opens one from one address. By a
 * hash of the whole token, so the key can't open anything, and a wrong or
 * replaced token has no part in the count of the right one.
 */
const linkKey = (req: Request): string => {
    const { token } = req.params;
    return parsePublicLinkToken(token)
        ? createHash('sha256').update(String(token)).digest('base64url')
        : 'malformed';
};

/** What a link shares, and what its folders hold. */
export const PUBLIC_LINK_LIMIT: RouteRateLimit = {
    scope: 'share:public',
    limit: 3_000,
    window: 60_000,
    key: linkKey,
};

/** Previews and files. */
export const PUBLIC_LINK_CONTENT_LIMIT: RouteRateLimit = {
    scope: 'share:public-content',
    limit: 6_000,
    window: 60_000,
    key: linkKey,
};
export const PUBLIC_LINK_CONTENT_CONCURRENT: RouteOptions['concurrent'] = {
    scope: 'share:public-content',
    limit: 200,
    key: linkKey,
};

/** Files a link's visitors start to send. */
export const UPLOAD_LINK_START_LIMIT: RouteRateLimit = {
    scope: 'share:upload-start',
    limit: 600,
    window: 60_000,
    key: linkKey,
};
/** Files they finish, or give up. */
export const UPLOAD_LINK_FINISH_LIMIT: RouteRateLimit = {
    scope: 'share:upload-finish',
    limit: 1_200,
    window: 60_000,
    key: linkKey,
};
