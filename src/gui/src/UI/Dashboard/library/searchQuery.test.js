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

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('window', {});
vi.stubGlobal('i18n', (key, vars) => (vars && ! Array.isArray(vars) ? `${key}(${Object.values(vars).join('|')})` : key));

const { buildCount, buildSearch, filterChips, isHiddenResult, locationOf, removeFilter, setRangeEnd, toggleValue, toWhere } = await import('./searchQuery.js');

const typeOf = name => ({ dateTaken: 'date', plates: 'number', released: 'boolean' })[name] ?? 'text';

describe('search filters', () => {
    beforeEach(() => {
        window.locale = 'en';
    });

    it('turns chosen values into any-of conditions and drops emptied ones', () => {
        let filters = toggleValue({}, 'collection', 'Harbour');
        filters = toggleValue(filters, 'collection', 'Hills');
        filters = toggleValue(filters, 'released', false);
        expect(toWhere(filters, typeOf)).toEqual({ collection: ['Harbour', 'Hills'], released: [false] });

        filters = toggleValue(filters, 'collection', 'Harbour');
        filters = toggleValue(filters, 'collection', 'Hills');
        expect(filters).toEqual({ released: { values: [false] } });
        expect(removeFilter(filters, 'released')).toEqual({});
    });

    it('sends open and closed ranges, numbers as numbers', () => {
        let filters = setRangeEnd({}, 'dateTaken', 'from', '2026-01-01');
        expect(toWhere(filters, typeOf)).toEqual({ dateTaken: { from: '2026-01-01' } });
        filters = setRangeEnd(filters, 'plates', 'to', '12');
        expect(toWhere(filters, typeOf).plates).toEqual({ to: 12 });
        expect(setRangeEnd(setRangeEnd({}, 'plates', 'to', '12'), 'plates', 'to', '')).toEqual({});
    });

    it('has either values or a range for a field, whichever was set last', () => {
        let filters = setRangeEnd({ assetId: { values: ['A-1'] } }, 'assetId', 'from', '3');
        expect(toWhere(filters, () => 'number')).toEqual({ assetId: { from: 3 } });
        filters = toggleValue(filters, 'assetId', 'A-1');
        expect(toWhere(filters)).toEqual({ assetId: ['A-1'] });
    });

    it('covers whole days, as the reader sees them, for when a file changed', () => {
        const { from, to } = toWhere({ modified: { from: '2026-03-01', to: '2026-03-01' } }).modified;
        expect(new Date(from).getTime()).toBe(new Date(2026, 2, 1).getTime());
        expect(new Date(to).getTime()).toBe(new Date(2026, 2, 2).getTime() - 1);
    });

    it('asks nothing without words or filters, and counts every file then', () => {
        expect(buildSearch({ query: '  ', folder: '/a/Photos', filters: {} })).toBeNull();
        expect(buildCount({ query: '', folder: '/a/Photos', filters: {} })).toEqual({ query: '', path: '/a/Photos' });
        expect(buildCount({ query: '', folder: null, filters: {} })).toEqual({ query: '', where: { isDir: false } });
        expect(buildSearch({ query: ' boat ', folder: null, filters: {}, sortBy: 'name', sortOrder: 'asc' }))
            .toEqual({ query: 'boat', sortBy: 'name', sortOrder: 'asc' });
        // A column only the Shared listing has.
        expect(buildSearch({ query: 'boat', folder: null, filters: {}, sortBy: 'shared_by', sortOrder: 'desc' }))
            .toEqual({ query: 'boat', sortBy: 'name', sortOrder: 'desc' });
    });

    it('has one chip per value and one per range', () => {
        const chips = filterChips({
            kind: { values: ['image'] },
            collection: { values: ['Harbour', '<b>x</b>'] },
            plates: { from: '2', to: '4' },
        }, typeOf);
        expect(chips.map(({ key, value, text }) => [key, value, text])).toEqual([
            ['kind', 'image', 'type: library_kind_image'],
            ['collection', 'Harbour', 'Collection: Harbour'],
            ['collection', '<b>x</b>', 'Collection: <b>x</b>'],
            ['plates', undefined, 'library_range_between(Plates|2|4)'],
        ]);
    });
});

describe('where a result is', () => {
    const home = { home: '/alice', homeLabel: 'Home' };

    it('is given from the folder searched, else from Home', () => {
        expect(locationOf('/alice/Photos/2024/a.jpg', { ...home, folder: '/alice/Photos' })).toBe('2024');
        expect(locationOf('/alice/Photos/a.jpg', { ...home, folder: '/alice/Photos' })).toBe('Photos');
        expect(locationOf('/alice/Photos/2024/a.jpg', home)).toBe('Photos/2024');
        expect(locationOf('/alice/a.jpg', home)).toBe('Home');
    });

    it('leaves the uuid out of a shared item’s', () => {
        expect(locationOf('/bob/0f8fad5b-d9cb-469f-a165-70867728950e/Photos/2024/a.jpg', home)).toBe('bob/Photos/2024');
    });

    it('counts a file in a hidden folder as hidden', () => {
        expect(isHiddenResult('/alice/.cache/a.jpg')).toBe(true);
        expect(isHiddenResult('/alice/Photos/a.jpg')).toBe(false);
    });
});
