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
import { parse_url_paths } from './urlPaths.js';
import { urlLaunchApp } from './urlLaunchApp.js';

const launches = (url, { inIframe = false } = {}) => {
    const { pathname } = new URL(url, 'https://puter.com');
    return urlLaunchApp({ urlPaths: parse_url_paths(pathname), inIframe });
};

describe('urlLaunchApp', () => {
    it('reads the app an /app/<name> address names, in any case', () => {
        expect(launches('/app/editor')).toBe('editor');
        expect(launches('/app/editor/')).toBe('editor');
        expect(launches('/APP/editor')).toBe('editor');
        expect(launches('/App/editor?file=%2Falice%2Fnotes.txt')).toBe('editor');
    });

    it('launches nothing from other addresses', () => {
        expect(launches('/')).toBe(null);
        expect(launches('/app')).toBe(null);
        expect(launches('/app/')).toBe(null);
        expect(launches('/action/sign-in')).toBe(null);
        expect(launches('/embed/sign-in')).toBe(null);
        expect(launches('/?app=editor')).toBe(null);
    });

    it('launches nothing inside a frame', () => {
        expect(launches('/app/editor', { inIframe: true })).toBe(null);
        expect(launches('/APP/editor', { inIframe: true })).toBe(null);
        expect(launches('/app/editor?embedded_in_popup=true', { inIframe: true })).toBe(null);
    });
});
