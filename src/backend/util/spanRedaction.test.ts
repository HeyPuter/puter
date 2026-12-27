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
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { newLinkNonce, publicLinkToken } from './publicLinkToken.js';
import { redactRequestSpan } from './spanRedaction.js';

const spanWith = (attributes?: Record<string, unknown>) =>
    ({
        attributes,
        setAttribute(name: string, value: unknown) {
            attributes![name] = value;
        },
    }) as unknown as Span;

describe('redactRequestSpan', () => {
    it('takes a link token out of every address and leaves the rest', () => {
        const uid = randomUUID();
        const token = publicLinkToken(
            { url_signature_secret: 'a-secret' },
            uid,
            newLinkNonce(),
        );
        const attributes: Record<string, unknown> = {
            'http.method': 'GET',
            'http.url': `http://api.puter.test/share/public/${token}/items`,
            'http.target': `/share/public/${token}/items`,
            'url.path': `/s/${token}`,
            'http.status_code': 200,
        };
        redactRequestSpan(spanWith(attributes));

        expect(JSON.stringify(attributes)).not.toContain(token);
        expect(attributes).toMatchObject({
            'http.method': 'GET',
            'http.target': `/share/public/${uid}.[redacted]/items`,
            'http.status_code': 200,
        });
    });

    it('does nothing to a span that is not recorded', () => {
        expect(() => redactRequestSpan(spanWith())).not.toThrow();
    });
});
