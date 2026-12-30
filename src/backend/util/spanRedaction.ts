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

import type { Span } from '@opentelemetry/api';
import { redactLinkTokens } from './publicLinkToken.js';

/** Where the HTTP instrumentation puts a request's address. */
const ADDRESS_ATTRIBUTES = ['http.url', 'http.target', 'url.full', 'url.path'];

/** Takes link tokens out of a request span: whoever reads one can open the link. */
export const redactRequestSpan = (span: Span): void => {
    // Only a recorded span has any.
    const { attributes } = span as Span & {
        attributes?: Record<string, unknown>;
    };
    for (const name of ADDRESS_ATTRIBUTES) {
        const value = attributes?.[name];
        if (typeof value !== 'string') continue;
        const redacted = redactLinkTokens(value);
        if (redacted !== value) span.setAttribute(name, redacted);
    }
};
