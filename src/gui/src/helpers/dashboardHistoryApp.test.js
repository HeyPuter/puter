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

import { afterEach, describe, expect, it } from 'vitest';
import { dashboardHistoryApp } from './dashboardHistoryApp.js';

const withState = (state) => {
    globalThis.window = { history: { state } };
    return dashboardHistoryApp();
};

afterEach(() => {
    delete globalThis.window;
});

describe('dashboardHistoryApp', () => {
    it('names the app an entry was pushed for', () => {
        expect(withState({ dashboard_app: 'editor' })).toBe('editor');
    });

    it('is null on an entry no app pushed', () => {
        expect(withState(null)).toBe(null);
        expect(withState(undefined)).toBe(null);
        expect(withState({})).toBe(null);
        expect(withState({ dashboard_app: '' })).toBe(null);
        expect(withState({ dashboard_app: 42 })).toBe(null);
    });
});
