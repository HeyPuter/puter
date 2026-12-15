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

import { describe, expect, it } from 'vitest';
import { appOwnUrl } from './appOwnUrl.js';

describe('appOwnUrl', () => {
    it('returns the index_url of an app hosted at its own address', () => {
        expect(appOwnUrl({ index_url: 'https://notes.example.com' })).toBe(
            'https://notes.example.com/',
        );
        expect(
            appOwnUrl({ index_url: 'http://notes.site.puter.localhost:4100/a' }),
        ).toBe('http://notes.site.puter.localhost:4100/a');
    });

    it('returns null for a built-in app', () => {
        expect(
            appOwnUrl({
                index_url: 'https://builtins.namespaces.puter.com/dev-center',
            }),
        ).toBeNull();
    });

    it('returns null without an http(s) index_url', () => {
        for (const index_url of [
            undefined,
            null,
            '',
            42,
            'not a url',
            'javascript:alert(1)',
            'data:text/html,hi',
        ]) {
            expect(appOwnUrl({ index_url })).toBeNull();
        }
        expect(appOwnUrl(null)).toBeNull();
        expect(appOwnUrl(undefined)).toBeNull();
    });
});
