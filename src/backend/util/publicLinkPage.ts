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

import { encode } from 'html-entities';

const RELATIVE = 'http://relative.invalid';

/**
 * The page at `/s/<token>`: the same for every link, since its script reads the
 * token from the address and asks the API. `script` is a path on this origin,
 * or a URL when the GUI is served from elsewhere; `uploadSources` are the
 * places a visitor's files go to.
 */
export const renderPublicLinkPage = ({
    title,
    apiOrigin,
    script,
    uploadSources = [],
}: {
    title: string;
    apiOrigin: string;
    script: string;
    uploadSources?: string[];
}): { html: string; csp: string } => {
    const config = JSON.stringify({ apiOrigin }).replace(/</g, '\\u003c');
    // The script's own directory: it loads its translations from there.
    const scripts = new URL('.', new URL(script, RELATIVE));
    const api = new URL(apiOrigin).origin;
    return {
        csp: [
            "default-src 'none'",
            `script-src ${scripts.origin === RELATIVE ? "'self'" : scripts.href}`,
            "style-src 'self'",
            `img-src 'self' ${api}`,
            `connect-src ${[api, ...uploadSources].join(' ')}`,
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
        ].join('; '),
        html: `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="robots" content="noindex, nofollow">
    <title>${encode(title)}</title>
    <link rel="stylesheet" href="/css/normalize.css">
    <link rel="stylesheet" href="/css/public-link.css">
</head>
<body>
    <main id="public-link"></main>
    <noscript>This page needs JavaScript.</noscript>
    <script type="application/json" id="public-link-config">${config}</script>
    <script defer src="${encode(script)}"></script>
</body>
</html>`,
    };
};
