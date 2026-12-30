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
import { createResultsLoader } from './resultsLoader.js';

const items = (...uids) => uids.map(uid => ({ uid, path: `/a/${uid}` }));
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

describe('results loader', () => {
    let search, shown, states, loader;

    beforeEach(() => {
        search = vi.fn();
        shown = [];
        states = [];
        loader = createResultsLoader({
            search,
            accepts: item => ! item.uid.startsWith('.'),
            onItems: (list, { first }) => {
                if ( first ) shown = [];
                shown.push(...list.map(({ uid }) => uid));
            },
            onState: state => states.push(state),
        });
    });

    it('drops the answer to an older search, whichever comes back first', async () => {
        const slow = deferred();
        search.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ items: items('new') });
        const first = loader.start({ query: 'b' });
        await loader.start({ query: 'bo' });
        slow.resolve({ items: items('old'), cursor: 'x' });
        await first;
        expect(shown).toEqual(['new']);
        expect(loader.state).toMatchObject({ loading: false, more: false });
    });

    it('has at most two searches open, and never sends those that a newer one replaced', async () => {
        const open = [];
        search.mockImplementation(() => {
            const answer = deferred();
            open.push(answer);
            return answer.promise;
        });
        const runs = ['b', 'bo', 'boa', 'boat'].map(query => loader.start({ query }));
        const asked = () => search.mock.calls.map(([{ query }]) => query);
        expect(asked()).toEqual(['b', 'bo']);
        expect(loader.state.loading).toBe(true);
        open[0].reject({ code: 'timeout' });
        await vi.waitFor(() => expect(asked()).toEqual(['b', 'bo', 'boat']));
        open[2].resolve({ items: items('boat') });
        await runs[3];
        expect(shown).toEqual(['boat']);
        open[1].resolve({ items: items('old') });
        await Promise.all(runs);
        expect(asked()).toEqual(['b', 'bo', 'boat']);
        expect(shown).toEqual(['boat']);
    });

    it('drops the failure of an older search', async () => {
        const slow = deferred();
        search.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ items: items('new') });
        const first = loader.start({ query: 'b' });
        await loader.start({ query: 'bo' });
        slow.reject({ message: 'gone' });
        await first;
        expect(loader.state.error).toBeNull();
    });

    it('keeps going through empty pages, saying it is still searching', async () => {
        search
            .mockResolvedValueOnce({ items: [], cursor: '1' })
            .mockResolvedValueOnce({ items: items('.hidden'), cursor: '2' })
            .mockResolvedValueOnce({ items: items('a'), cursor: '3' });
        await loader.start({ query: 'b' });
        expect(search.mock.calls.map(([params]) => params.cursor)).toEqual([undefined, '1', '2']);
        expect(states.some(state => state.searching)).toBe(true);
        expect(shown).toEqual(['a']);
        expect(loader.state).toMatchObject({ searching: false, more: true });
    });

    it('stops looking through empty pages when told to, and goes on from there', async () => {
        const slow = deferred();
        search.mockResolvedValueOnce({ items: [], cursor: '1' }).mockReturnValueOnce(slow.promise);
        const run = loader.start({ query: 'b' });
        await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(2));
        loader.pause();
        slow.resolve({ items: items('a'), cursor: '2' });
        await run;
        expect(shown).toEqual([]);
        expect(loader.state).toMatchObject({ loading: false, searching: false, paused: true, more: true });

        search.mockResolvedValueOnce({ items: items('a') });
        const more = loader.more();
        expect(loader.state).toMatchObject({ searching: true, paused: false });
        await more;
        expect(search.mock.calls[2][0].cursor).toBe('1');
        expect(shown).toEqual(['a']);
        expect(loader.state).toMatchObject({ searching: false, more: false });
    });

    it('is done when it turns out that nothing matches', async () => {
        const slow = deferred();
        search.mockResolvedValueOnce({ items: [], cursor: '1' }).mockReturnValueOnce(slow.promise);
        const run = loader.start({ query: 'b' });
        await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(2));
        await loader.finish();
        expect(loader.state).toMatchObject({ loading: false, searching: false, more: false });
        slow.resolve({ items: items('a') });
        await run;
        expect(shown).toEqual([]);

        // Not when there is something, whatever the count says.
        search.mockResolvedValueOnce({ items: items('a'), cursor: '1' });
        await loader.start({ query: 'a' });
        await loader.finish();
        expect(loader.state.more).toBe(true);
    });

    it('can’t be stopped once results are on their way to the screen', async () => {
        const drawing = deferred();
        loader = createResultsLoader({ search, onItems: () => drawing.promise, onState: () => {} });
        search.mockResolvedValueOnce({ items: [], cursor: '1' }).mockResolvedValueOnce({ items: items('a'), cursor: '2' });
        const run = loader.start({ query: 'b' });
        await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(2));
        await Promise.resolve();
        await Promise.resolve();
        loader.pause();
        drawing.resolve();
        await run;
        expect(loader.state).toMatchObject({ loading: false, paused: false, more: true });
    });

    it('stops when nothing matches, or a cursor stands still', async () => {
        search.mockResolvedValue({ items: [], cursor: 'same' });
        await loader.start({ query: 'b' });
        expect(search).toHaveBeenCalledTimes(2);
        expect(loader.state).toMatchObject({ loading: false, more: false });
    });

    it('loads one page at a time and no file twice', async () => {
        search.mockResolvedValueOnce({ items: items('a', 'b'), cursor: '1' });
        await loader.start({ query: 'b' });
        const next = deferred();
        search.mockReturnValueOnce(next.promise);
        const more = loader.more();
        await loader.more();
        expect(search).toHaveBeenCalledTimes(2);
        next.resolve({ items: items('b', 'c') });
        await more;
        expect(shown).toEqual(['a', 'b', 'c']);
        await loader.more();
        expect(search).toHaveBeenCalledTimes(2);
    });

    it('shows as many as it was asked to at once, in as few requests as that takes', async () => {
        const firsts = [];
        loader = createResultsLoader({ search, onItems: (list, { first }) => {
            firsts.push(first);
            shown.push(...list.map(({ uid }) => uid));
        }, onState: () => {} });
        const many = Array.from({ length: 200 }, (_, i) => `n${i}`);
        search.mockResolvedValueOnce({ items: items(...many), cursor: '1' })
            .mockRejectedValueOnce({ message: 'timeout' })
            .mockResolvedValueOnce({ items: items('a', 'b'), cursor: '2' });
        await loader.start({ query: 'b' }, { atLeast: 202 });
        expect([shown, loader.state.error]).toEqual([[], { message: 'timeout' }]);
        await loader.more();
        expect([shown, firsts]).toEqual([[...many, 'a', 'b'], [true]]);
        expect(search.mock.calls.map(([{ limit, cursor }]) => [limit, cursor])).toEqual([[200, undefined], [50, '1'], [50, '1']]);
        search.mockResolvedValueOnce({ items: items('c') });
        await loader.more();
        expect([shown.length, firsts]).toEqual([203, [true, false]]);
    });

    it('tries the page that failed again', async () => {
        search.mockResolvedValueOnce({ items: items('a'), cursor: '1' }).mockRejectedValueOnce({ message: 'timeout' });
        await loader.start({ query: 'b' });
        await loader.more();
        expect(loader.state.error).toEqual({ message: 'timeout' });
        search.mockResolvedValueOnce({ items: items('b') });
        await loader.more();
        expect(search.mock.calls[2][0].cursor).toBe('1');
        expect(shown).toEqual(['a', 'b']);
        expect(loader.state.error).toBeNull();
    });

    it('shows nothing once stopped', async () => {
        const slow = deferred();
        search.mockReturnValueOnce(slow.promise);
        const run = loader.start({ query: 'b' });
        loader.stop();
        slow.resolve({ items: items('a') });
        await run;
        expect(shown).toEqual([]);
    });
});
