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
import { appLinkFile, bootsDashboard } from './bootsDashboard.js';

const boots = (url, { inIframe = false, embeddedInPopup = false } = {}) => {
    const { pathname } = new URL(url, 'https://puter.com');
    return bootsDashboard({ pathname, inIframe, embeddedInPopup });
};

describe('bootsDashboard', () => {
    it('boots the dashboard at the root, its alias, and app landings', () => {
        expect(boots('/')).toBe(true);
        expect(boots('/dashboard')).toBe(true);
        expect(boots('/dashboard/')).toBe(true);
        expect(boots('/app/editor')).toBe(true);
    });

    it('boots the dashboard on every path the desktop would launch an app from', () => {
        expect(boots('/APP/editor')).toBe(true);
        expect(boots('/App/editor/')).toBe(true);
        expect(boots('/app/editor/more')).toBe(true);
        expect(boots('/app//editor')).toBe(true);
        expect(boots('/app')).toBe(false);
        expect(boots('/app/editor', { inIframe: true })).toBe(false);
    });

    it('boots the desktop on action pages', () => {
        expect(boots('/action/sign-in')).toBe(false);
    });

    it('boots the desktop for flows only the desktop handles', () => {
        expect(boots('/', { inIframe: true })).toBe(false);
        expect(boots('/', { embeddedInPopup: true })).toBe(false);
    });

    it('keeps /dashboard on the dashboard even inside an iframe', () => {
        expect(boots('/dashboard', { inIframe: true })).toBe(true);
    });

    it('boots the dashboard whatever the query asks for', () => {
        expect(boots('/?shared=%2Fann%2Fuid%2Fnotes.txt')).toBe(true);
        expect(boots('/?download=https%3A%2F%2Fexample.com%2Ffile.zip')).toBe(true);
        expect(boots('/?app=explorer&path=%2Falice%2FDocuments')).toBe(true);
        expect(boots('/app/editor?app=explorer')).toBe(true);
        expect(boots('/app/editor?puter.fullpage=true')).toBe(true);
        expect(boots('/app/editor?puter.fullpage=false')).toBe(true);
        expect(boots('/?puter.fullpage=1')).toBe(true);
    });
});

describe('appLinkFile', () => {
    const file = (url) => {
        const { pathname, searchParams } = new URL(url, 'https://puter.com');
        return appLinkFile(pathname, searchParams);
    };

    it('reads the file an app link names', () => {
        expect(file('/app/editor?file=0f8fad5b-d9cb-469f-a165-70867728950e')).toBe('0f8fad5b-d9cb-469f-a165-70867728950e');
        expect(file('/app/editor/?file=%2Falice%2Fnotes.txt')).toBe('/alice/notes.txt');
    });

    it('reads the file from an app link in any case', () => {
        expect(file('/APP/editor?file=%2Falice%2Fnotes.txt')).toBe('/alice/notes.txt');
    });

    it('ignores other pages and an empty value', () => {
        expect(file('/app/editor')).toBe(null);
        expect(file('/app/editor?file=')).toBe(null);
        expect(file('/?file=%2Falice%2Fnotes.txt')).toBe(null);
        expect(file('/app/editor/extra?file=%2Falice%2Fnotes.txt')).toBe(null);
    });
});
