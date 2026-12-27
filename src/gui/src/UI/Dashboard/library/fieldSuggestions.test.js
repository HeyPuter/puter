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

describe('names and values in use', () => {
    let searchCounts, inUse, valuesInUse, suggestions;
    const asked = () => searchCounts.mock.calls.map(([params]) => params);
    const names = () => suggestions.known().map(({ name }) => name);
    const startingWith = (all, start) => all.filter(one => (one.name ?? one).replace(/_/g, '').toLowerCase().startsWith(start)).slice(0, 50);

    beforeEach(() => {
        inUse = [{ name: 'assetId', type: 'text' }, { name: 'kind', type: 'text' }, { name: 'shelf_no', type: 'number' }, { name: 'width', type: 'number' }];
        valuesInUse = ['Sea', 'pier'];
        searchCounts = vi.fn(async ({ fieldPrefix, fields, valuePrefix }) => ({
            fields: fields
                ? [{ name: fields[0], type: 'text', values: startingWith(valuesInUse, valuePrefix).map(value => ({ value, count: 1 })) }]
                : startingWith(inUse, fieldPrefix),
        }));
        vi.stubGlobal('puter', { fs: { searchCounts } });
        suggestions = createFieldSuggestions();
    });

    it('are the standard fields and the items’ own at once, then those in use', async () => {
        expect(names()).toContain('dateTaken');
        suggestions.learnFrom({ crew: ['Ana'], creator: 'Ana', height: 3 });
        expect(names().at(-1)).toBe('crew');
        expect(searchCounts).not.toHaveBeenCalled();
        await suggestions.findNames('');
        expect(suggestions.known().slice(-3)).toEqual([
            { name: 'crew', type: 'list', label: 'Crew' },
            { name: 'assetId', type: 'text', label: 'Asset ID' },
            { name: 'shelf_no', type: 'number', label: 'Shelf no' },
        ]);
        expect(names()).not.toContain('kind');
        expect(names()).not.toContain('width');
    });

    it('aren’t asked for again once all of them are known', async () => {
        await Promise.all([suggestions.findNames(''), suggestions.findNames('')]);
        await suggestions.findNames('Shelf no');
        expect(asked()).toEqual([{ fieldPrefix: '' }]);
        expect(await suggestions.values('tags', 's')).toEqual(['Sea']);
        expect(await suggestions.values('tags', 'S')).toEqual(['Sea']);
        // The box itself leaves out the ones that don't fit any more.
        expect(await suggestions.values('tags', 'Se')).toEqual(['Sea']);
        expect(await suggestions.values('crew', '')).toEqual(['Sea', 'pier']);
        expect(asked().slice(1)).toEqual([{ fields: ['tags'], valuePrefix: 's' }, { fields: ['crew'], valuePrefix: '' }]);
    });

    it('are asked for as they are typed when there are more than one answer has', async () => {
        inUse.unshift(...Array.from({ length: 60 }, (_, i) => ({ name: `a${i}`, type: 'text' })));
        await suggestions.findNames('');
        expect(names()).not.toContain('shelf_no');
        await suggestions.findNames('SHELF N');
        expect(names()).toContain('shelf_no');
        await suggestions.findNames('Shelf no');
        expect(asked()).toEqual([{ fieldPrefix: '' }, { fieldPrefix: 'shelfn' }]);
    });

    it('are fewer without an answer, not an error, and are asked for the next time', async () => {
        searchCounts.mockRejectedValueOnce({ message: 'down' }).mockRejectedValueOnce({ message: 'down' });
        await suggestions.findNames('shelf');
        expect(await suggestions.values('creator', '')).toEqual([]);
        expect(names()).toContain('title');
        expect(names()).not.toContain('shelf_no');
        await suggestions.findNames('shelf');
        expect(names()).toContain('shelf_no');
        expect(await suggestions.values('creator', '')).toEqual(['Sea', 'pier']);
    });

    it('may not be all of them when it took too long, or while files are being indexed', async () => {
        searchCounts.mockResolvedValueOnce({ fields: [] });
        await suggestions.findNames('');
        searchCounts.mockResolvedValueOnce({ fields: inUse.slice(0, 1), indexing: true });
        await suggestions.findNames('');
        expect(names()).toContain('assetId');
        await suggestions.findNames('');
        expect(names()).toContain('shelf_no');
        searchCounts.mockResolvedValueOnce({ fields: [] });
        expect(await suggestions.values('creator', '')).toEqual([]);
        expect(await suggestions.values('creator', 'p')).toEqual(['pier']);
    });

    describe('while answers are slow', () => {
        let held;
        /** Answers the oldest question there is. */
        const answer = async () => {
            held.shift()();
            await new Promise(resolve => setTimeout(resolve, 0));
        };
        beforeEach(() => {
            held = [];
            const inTime = searchCounts.getMockImplementation();
            searchCounts.mockImplementation(async (params) => {
                await new Promise(resolve => held.push(resolve));
                return await inTime(params);
            });
        });

        it('don’t hold up the word for its first letter, and leave out what nobody waits for', async () => {
            let typed = 'p';
            const type = (text) => {
                typed = text;
                return suggestions.values('tags', text, () => typed === text);
            };
            type('p');
            type('pi');
            type('pie');
            const last = type('pier');
            expect(asked().map(({ valuePrefix }) => valuePrefix)).toEqual(['p', 'pi']);
            // Two go out at a time.
            await answer();
            expect(asked().map(({ valuePrefix }) => valuePrefix)).toEqual(['p', 'pi', 'pier']);
            await answer();
            await answer();
            expect(await last).toEqual(['pier']);
        });

        it('are still asked for when someone else waits for the same', async () => {
            suggestions.values('tags', '');
            suggestions.values('crew', '');
            let isTyping = true;
            suggestions.findNames('shelf', () => isTyping);
            const waiting = suggestions.waitForName('Shelf');
            isTyping = false;
            await answer();
            await answer();
            await answer();
            await waiting;
            expect(names()).toContain('shelf_no');
            expect(asked()).toHaveLength(3);
        });
    });

    it('are waited for, but not for long', async () => {
        vi.useFakeTimers();
        try {
            let answer;
            searchCounts.mockReturnValueOnce(new Promise((resolve) => {
                answer = resolve;
            }));
            const isDone = vi.fn();
            const waiting = (async () => {
                await suggestions.waitForName('Shelf');
                isDone();
            })();
            await vi.advanceTimersByTimeAsync(2900);
            expect(isDone).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(200);
            expect(isDone).toHaveBeenCalled();
            answer({ fields: [] });
            await waiting;
        } finally {
            vi.useRealTimers();
        }
    });
});
