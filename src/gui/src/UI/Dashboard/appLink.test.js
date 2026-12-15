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

import { describe, it, expect } from 'vitest';
import { appCopyLink } from './appLink.js';

describe('appCopyLink', () => {
    it('copies the app\'s index_url', () => {
        expect(appCopyLink({ indexUrl: 'https://editor.puter.site/' }))
            .toBe('https://editor.puter.site/');
    });

    it('prefers a website shortcut\'s own site address', () => {
        expect(appCopyLink({ targetLink: 'https://example.com/', indexUrl: 'https://other.example/' }))
            .toBe('https://example.com/');
    });

    it('has no link for a built-in app, an app without an index_url, or a folder', () => {
        expect(appCopyLink({ indexUrl: 'https://builtins.namespaces.puter.com/explorer' })).toBe('');
        expect(appCopyLink({})).toBe('');
        expect(appCopyLink(undefined)).toBe('');
    });
});
