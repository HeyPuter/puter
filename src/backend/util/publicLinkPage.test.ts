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
import { renderPublicLinkPage } from './publicLinkPage.js';

const directives = (csp: string) =>
    Object.fromEntries(
        csp.split('; ').map((part) => {
            const [name, ...sources] = part.split(' ');
            return [name, sources.join(' ')];
        }),
    );

describe('renderPublicLinkPage', () => {
    it('allows this origin and the API, and nothing inline or framed', () => {
        const { csp } = renderPublicLinkPage({
            title: 'Puter',
            apiOrigin: 'https://api.example.test/ignored',
            script: '/dist/public-link.min.js?v=1',
        });
        expect(directives(csp)).toEqual({
            'default-src': "'none'",
            'script-src': "'self'",
            'style-src': "'self'",
            'img-src': "'self' https://api.example.test",
            'connect-src': 'https://api.example.test',
            'base-uri': "'none'",
            'form-action': "'none'",
            'frame-ancestors': "'none'",
        });
    });

    it('lets files be sent to the places given, and nowhere else', () => {
        const uploadSources = [
            'https://photos.storage.example.test/',
            'https://storage.example.test/photos/',
        ];
        const page = {
            title: 'Puter',
            apiOrigin: 'https://api.example.test',
            script: '/dist/public-link.min.js',
        };
        const { csp, html } = renderPublicLinkPage({ ...page, uploadSources });
        const without = renderPublicLinkPage(page);
        expect(directives(csp)).toEqual({
            ...directives(without.csp),
            'connect-src': `https://api.example.test ${uploadSources.join(' ')}`,
        });
        expect(html).toBe(without.html);
    });

    it('allows scripts only from the directory of a bundle served elsewhere', () => {
        const { csp, html } = renderPublicLinkPage({
            title: 'Puter',
            apiOrigin: 'https://api.example.test',
            script: 'https://static.example.test/gui/dist/public-link.min.js?v=1&w=2',
        });
        expect(directives(csp)['script-src']).toBe(
            'https://static.example.test/gui/dist/',
        );
        expect(html).toContain(
            'src="https://static.example.test/gui/dist/public-link.min.js?v=1&amp;w=2"',
        );
    });

    it('escapes what the deployment configures', () => {
        const { html } = renderPublicLinkPage({
            title: '</title><script>1</script>',
            apiOrigin: 'https://api.example.test/</script><script>2</script>',
            script: '/dist/public-link.min.js',
        });
        expect(html).not.toContain('<script>');
    });
});
