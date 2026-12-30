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

globalThis.i18n = key => key;
const { createFieldSuggestions } = await import('./fieldSuggestions.js');
const { searchInTurn } = await import('./libraryClient.js');

describe('names and values in use', () => {
    let searchCounts, search, suggestions;

    beforeEach(() => {
        searchCounts = vi.fn(async ({ fields }) => (fields
            ? { fields: [{ name: fields[0], type: 'text', values: [{ value: 'Ana', count: 2 }] }] }
            : { total: 4, fields: [
                { name: 'kind', type: 'text', values: [{ value: 'image', count: 4 }] },
                { name: 'tags', type: 'list', values: [{ value: 'sea', count: 3 }, { value: 'pier', count: 1 }] },
                { name: 'assetId', type: 'text', values: [] },
            ] }));
        search = vi.fn(async () => ({ items: [{ customMetadata: { shelf_no: 3, creator: 'Ana', width: 10 } }, { customMetadata: { assetId: 'x' } }, {}] }));
        vi.stubGlobal('puter', { fs: { searchCounts, search } });
        suggestions = createFieldSuggestions({ folder: '/alice/Photos' });
    });

    it('are the standard fields and the item’s own at once, then those counted in the library and of files nearby', async () => {
        const names = () => suggestions.known().map(({ name }) => name);
        expect(names()).toContain('dateTaken');
        suggestions.learnFrom({ crew: ['Ana'], creator: 'Ana', height: 3 });
        expect(names().at(-1)).toBe('crew');
        expect(searchCounts).not.toHaveBeenCalled();
        await suggestions.load();
        await suggestions.load();
        expect(searchCounts.mock.calls).toEqual([[{ query: '', where: {} }]]);
        expect(search.mock.calls).toEqual([[{ query: '', path: '/alice/Photos', limit: 100, customMetadata: true }]]);
        expect(names()).not.toContain('kind');
        expect(names()).not.toContain('width');
        expect(suggestions.known().slice(-3).sort((a, b) => a.name.localeCompare(b.name))).toEqual([{ name: 'assetId', type: 'text', label: 'Asset ID' }, { name: 'crew', type: 'list', label: 'Crew' }, { name: 'shelf_no', type: 'number', label: 'Shelf no' }]);
    });

    it('ask for a field’s values once, and not when they came along', async () => {
        await suggestions.load();
        expect(await suggestions.values('tags')).toEqual(['sea', 'pier']);
        expect(searchCounts).toHaveBeenCalledTimes(1);
        expect(await suggestions.values('creator')).toEqual(['Ana']);
        expect(await suggestions.values('creator')).toEqual(['Ana']);
        expect(searchCounts.mock.calls.slice(1)).toEqual([[{ query: '', where: {}, fields: ['creator'] }]]);
    });

    it('look at files nearby in turn with other searches', async () => {
        const answers = [];
        const others = [1, 2].map(() => searchInTurn(() => new Promise(resolve => answers.push(resolve)), () => true));
        const loaded = suggestions.load();
        await vi.waitFor(() => expect(searchCounts).toHaveBeenCalled());
        expect(search).not.toHaveBeenCalled();
        answers[0]();
        await loaded;
        expect(search).toHaveBeenCalledTimes(1);
        answers[1]();
        await Promise.all(others);
    });

    it('are fewer without an answer, not an error', async () => {
        searchCounts.mockRejectedValue({ message: 'down' });
        search.mockRejectedValue({ message: 'down' });
        await suggestions.load();
        expect(suggestions.known().map(({ name }) => name)).toContain('title');
        expect(await suggestions.values('creator')).toEqual([]);
    });
});
