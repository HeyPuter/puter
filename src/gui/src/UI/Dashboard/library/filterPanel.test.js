// @vitest-environment jsdom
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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.i18n = (key, vars) => (vars && ! Array.isArray(vars) ? `${key}(${Object.values(vars).join('|')})` : key);
const { createFilterPanel } = await import('./filterPanel.js');

const values = (...pairs) => pairs.map(([value, count]) => ({ value, count }));
const field = (name, type, ...pairs) => ({ name, type, values: values(...pairs) });
const many = (length, from = 0) => Array.from({ length }, (_, i) => [`c${from + i}`, 100 - i]);

describe('filter panel', () => {
    let panel, onChange, onRetry, suggest;
    const group = key => panel.root.querySelector(`[data-filter="${key}"]`);
    const order = () => [...panel.root.querySelectorAll('.library-filter-group')].map(node => node.dataset.filter);
    const options = key => [...group(key).querySelectorAll('.library-filter-option')].map(option => option.textContent);
    const box = (key, value) => group(key).querySelector(`input[data-value="${value}"]`);
    const typeBox = key => group(key).querySelector('.library-input');
    const button = (key, text) => [...group(key).querySelectorAll('button')].find(node => ! node.hidden && node.textContent.startsWith(text));
    const isLoading = key => group(key).getAttribute('aria-busy') === 'true';
    const skeleton = () => panel.root.querySelector('.library-filter-skeleton');
    const status = () => panel.root.querySelector('[role="status"]');

    beforeEach(() => {
        onRetry = vi.fn();
        onChange = vi.fn();
        suggest = vi.fn(async () => []);
        panel = createFilterPanel({ onChange, onRetry, suggest });
        document.body.append(panel.root);
    });
    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('starts with the date modified, and shows that the rest is loading', () => {
        expect(order()).toEqual(['modified']);
        expect(skeleton().hidden).toBe(true);
        panel.setLoading();
        expect(skeleton().hidden).toBe(false);
        expect(status().textContent).toBe('library_filters_loading');
        panel.land([field('collection', 'text', ['Hills', 3])]);
        expect(skeleton().hidden).toBe(true);
        expect(status().textContent).toBe('');
    });

    it('has the fields that were counted, the type of file first, with values as text', () => {
        panel.land([
            field('collection', 'text', ['<img src=x>', 3]),
            { name: 'plates', type: 'number' },
            { name: 'dateTaken', type: 'date' },
            field('kind', 'text', ['image', 7]),
            field('mood', 'text'),
        ]);
        expect(order()).toEqual(['modified', 'kind', 'collection', 'plates', 'dateTaken']);
        expect(options('collection')).toEqual(['<img src=x>3']);
        expect(group('collection').querySelector('img')).toBeNull();
        expect(options('kind')).toEqual(['library_kind_image7']);
        expect(group('collection').querySelector('legend').textContent).toBe('Collection');
        expect([...group('plates').querySelectorAll('input')].map(input => input.type)).toEqual(['number', 'number']);
        expect([...group('dateTaken').querySelectorAll('input')].map(input => input.type)).toEqual(['date', 'date']);
    });

    it('reports what is chosen, yes/no as booleans', () => {
        panel.land([field('collection', 'text', ['Hills', 1]), field('released', 'boolean', ['true', 2])]);
        expect(options('released')).toEqual(['yes2']);
        box('collection', 'Hills').click();
        box('released', 'true').click();
        expect(onChange).toHaveBeenLastCalledWith({ collection: { values: ['Hills'] }, released: { values: [true] } });
        expect(panel.typeOf('released')).toBe('boolean');
    });

    it('reports the ends of a range', () => {
        panel.land([{ name: 'plates', type: 'number' }]);
        const [from] = group('plates').querySelectorAll('input');
        from.value = '3';
        from.dispatchEvent(new Event('change'));
        expect(onChange).toHaveBeenCalledWith({ plates: { from: '3' } });
        panel.setFilters({});
        expect(from.value).toBe('');
        // What is being typed stays when counts arrive.
        from.focus();
        from.value = '5';
        panel.land([{ name: 'plates', type: 'number' }]);
        expect(from.value).toBe('5');
    });

    describe('a field that holds another type of value in other files', () => {
        it('gets the control for it, with what is chosen', () => {
            panel.land([field('state', 'boolean', ['true', 2], ['false', 1])]);
            box('state', 'true').click();
            panel.land([field('state', 'text', ['draft', 3], ['published', 1])]);
            expect(options('state')).toEqual(['yes0', 'draft3', 'published1']);
            box('state', 'draft').click();
            expect(onChange).toHaveBeenLastCalledWith({ state: { values: [true, 'draft'] } });
            expect(panel.typeOf('state')).toBe('text');
            // No match says nothing about its type.
            panel.land([field('state', 'boolean')]);
            expect(panel.typeOf('state')).toBe('text');
        });

        it('keeps the list a value was picked from, also in another search', () => {
            panel.land([field('assetId', 'text', ['A-1', 3])]);
            box('assetId', 'A-1').click();
            panel.expect('pier');
            panel.land([{ name: 'assetId', type: 'number' }]);
            expect(group('assetId').querySelector('input[type="number"]')).toBeNull();
            expect(box('assetId', 'A-1').checked).toBe(true);
            expect(panel.typeOf('assetId')).toBe('text');
            // Not picked any more, so the range can take its place.
            box('assetId', 'A-1').click();
            panel.setFilters({});
            panel.land([{ name: 'assetId', type: 'number' }]);
            expect(group('assetId').querySelectorAll('input[type="number"]')).toHaveLength(2);
        });

        it('gets another range, unless one is set', () => {
            const inputs = () => [...group('plates').querySelectorAll('input')];
            panel.land([{ name: 'plates', type: 'number' }]);
            inputs()[0].focus();
            panel.land([{ name: 'plates', type: 'date' }]);
            expect(inputs().map(input => input.type)).toEqual(['date', 'date']);
            expect(document.activeElement).toBe(panel.root);
            panel.setFilters({ plates: { from: '2026-01-02' } });
            panel.land([{ name: 'plates', type: 'number' }]);
            expect([panel.typeOf('plates'), inputs()[0].value]).toEqual(['date', '2026-01-02']);
        });
    });

    it('doesn’t say that nothing has a chosen value that is missing among the most common', () => {
        panel.setFilters({ creator: { values: ['Zoe'] } });
        panel.land([field('creator', 'text', ...many(50))]);
        expect(options('creator')[0]).toBe('Zoe');
        panel.land([field('creator', 'text', ...many(50))]);
        expect(options('creator')[0]).toBe('Zoe');
        panel.land([field('creator', 'text', ...many(49))]);
        expect(options('creator')[0]).toBe('Zoe0');
    });

    describe('while counts load again', () => {
        it('keeps every group and row where it is, and says which ones are loading', () => {
            panel.land([field('kind', 'text', ['image', 7], ['pdf', 2]), field('collection', 'text', ['Hills', 5], ['Harbour', 1])]);
            const [hills] = group('collection').querySelectorAll('label');
            panel.setLoading();
            expect([isLoading('kind'), isLoading('collection')]).toEqual([true, true]);
            expect(options('collection')).toEqual(['Hills5', 'Harbour1']);
            expect(hills.isConnected).toBe(true);
            expect(skeleton().hidden).toBe(true);

            // One at a time, in whichever order they come.
            panel.land([field('collection', 'text', ['Harbour', 9], ['Hills', 2]), field('creator', 'text', ['Ana', 1])]);
            expect([isLoading('kind'), isLoading('collection')]).toEqual([true, false]);
            expect(options('collection')).toEqual(['Hills2', 'Harbour9']);
            expect(options('kind')).toEqual(['library_kind_image7', 'library_kind_pdf2']);
            expect(order()).toEqual(['modified', 'kind', 'collection', 'creator']);
        });

        it('gives the place of a value nothing has to another one, and never adds rows', () => {
            panel.land([field('collection', 'text', ['a', 3], ['b', 2])]);
            panel.land([field('collection', 'text', ['x', 9], ['b', 5], ['y', 4])]);
            expect(options('collection')).toEqual(['x9', 'b5']);
            button('collection', 'usage_show_more(1)').click();
            expect(options('collection')).toEqual(['x9', 'b5', 'y4']);
            panel.land([field('collection', 'text', ['y', 1])]);
            expect(options('collection')).toEqual(['x0', 'b0', 'y1']);
        });

        it('keeps the focus and what is chosen, whether or not anything has it', () => {
            panel.land([field('collection', 'text', ['Hills', 1])]);
            box('collection', 'Hills').focus();
            box('collection', 'Hills').click();
            panel.setLoading();
            expect(box('collection', 'Hills').checked).toBe(true);
            panel.land([field('collection', 'text', ['Harbour', 4])]);
            expect(options('collection')).toEqual(['Hills0']);
            expect(box('collection', 'Hills').checked).toBe(true);
            expect(document.activeElement).toBe(box('collection', 'Hills'));
        });

        it('takes case and accents for the same value, as the search does', () => {
            panel.land([field('collection', 'text', ['Árts', 1])]);
            panel.land([field('collection', 'text', ['arts', 2])]);
            expect(options('collection')).toEqual(['Árts2']);
        });
    });

    it('starts its lists over for another search, once that is counted', () => {
        panel.land([field('collection', 'text', ['Hills', 5]), { name: 'plates', type: 'number' }, field('creator', 'text', ['Ana', 1])]);
        box('creator', 'Ana').click();
        const [from] = group('plates').querySelectorAll('input');
        from.value = '3';
        from.dispatchEvent(new Event('change'));
        panel.expect('boat');
        panel.setLoading();
        expect(options('collection')).toEqual(['Hills5']);
        // Only what it can't do without.
        expect(panel.needed()).toEqual(['kind', 'tags', 'creator']);
        panel.land([field('creator', 'text', ['Bo', 3]), field('kind', 'text', ['image', 2]), field('collection', 'text', ...many(9))]);
        expect(order()).toEqual(['modified', 'plates', 'kind', 'creator', 'collection']);
        expect(group('plates').querySelector('input').value).toBe('3');
        expect(options('collection')).toHaveLength(8);
        expect(options('creator')).toEqual(['Ana0', 'Bo3']);
        expect(box('creator', 'Ana').checked).toBe(true);

        panel.expect('boat');
        panel.land([field('collection', 'text', ['c0', 1])]);
        expect(order()).toEqual(['modified', 'plates', 'kind', 'creator', 'collection']);
        box('kind', 'image').click();
        panel.expect('pier');
        panel.setUncounted(['kind', 'creator'], true);
        expect(order()).toEqual(['modified', 'plates', 'kind', 'creator']);
        expect(options('kind').length).toBeGreaterThan(1);
        expect(box('kind', 'image').checked).toBe(true);
    });

    it('folds a long list, but never a chosen value', () => {
        panel.land([field('collection', 'text', ...many(12))]);
        expect(options('collection')).toHaveLength(8);
        panel.setFilters({ collection: { values: ['c11'] } });
        expect(options('collection')).toHaveLength(9);
        expect(box('collection', 'c11').checked).toBe(true);
        button('collection', 'usage_show_more(3)').click();
        expect(options('collection')).toHaveLength(12);
        button('collection', 'show_less').click();
        expect(options('collection')).toHaveLength(9);
    });

    describe('what couldn’t be counted', () => {
        const enter = (key, text) => {
            typeBox(key).value = text;
            typeBox(key).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
        };

        it('can be filtered by typing a value', () => {
            panel.setLoading();
            panel.setUncounted(['kind', 'tags'], false);
            expect(typeBox('tags').getAttribute('aria-label')).toBe('library_type_value_for(library_field_tags)');
            enter('tags', '  sea ');
            expect(onChange).toHaveBeenLastCalledWith({ tags: { values: ['sea'] } });
            expect(options('tags')).toEqual(['sea']);
            expect(box('tags', 'sea').checked).toBe(true);
            expect(typeBox('tags').value).toBe('');
            // Typing it again doesn't take it off.
            enter('tags', 'Sea');
            expect(onChange).toHaveBeenCalledTimes(1);
            // The types of file are known without counting.
            expect(options('kind')).toContain('library_kind_pdf');
            expect(typeBox('kind').hidden).toBe(true);
        });

        it('keeps the values it had, without their old numbers', () => {
            panel.land([field('collection', 'text', ['Hills', 9], ['Harbour', 1]), field('released', 'boolean', ['true', 1])]);
            panel.setLoading();
            panel.setUncounted(['collection', 'released'], false);
            expect(options('collection')).toEqual(['Hills', 'Harbour']);
            expect(isLoading('collection')).toBe(false);
            expect(typeBox('collection').hidden).toBe(true);
            button('collection', 'library_type_value').click();
            expect(document.activeElement).toBe(typeBox('collection'));
            expect(button('released', 'library_type_value')).toBeUndefined();
            panel.land([field('collection', 'text', ['Hills', 3], ['Harbour', 2])]);
            expect(options('collection')).toEqual(['Hills3', 'Harbour2']);
        });

        it('offers typing a value too when there are more than are counted', () => {
            panel.land([field('creator', 'text', ...many(50)), field('collection', 'text', ...many(3))]);
            expect(button('creator', 'library_type_value')).toBeDefined();
            expect(button('collection', 'library_type_value')).toBeUndefined();
        });

        it('suggests values that start with what is typed, and takes them as they are spelled', async () => {
            vi.useFakeTimers();
            try {
                panel.land([field('creator', 'text', ...many(50))]);
                button('creator', 'library_type_value').click();
                expect(suggest).not.toHaveBeenCalled();
                suggest.mockResolvedValue(['Zoë', 'Zora']);
                const type = async (value, inputType = 'insertText') => {
                    typeBox('creator').value = value;
                    typeBox('creator').dispatchEvent(new InputEvent('input', { inputType }));
                    await vi.advanceTimersByTimeAsync(150);
                };
                await type('zo');
                expect(suggest.mock.calls).toEqual([['creator', 'zo', expect.any(Function)]]);
                const offered = document.getElementById(typeBox('creator').getAttribute('list'));
                expect([...offered.children].map(option => option.value)).toEqual(['Zoë', 'Zora']);
                expect(onChange).not.toHaveBeenCalled();
                enter('creator', 'zoe');
                expect(onChange).toHaveBeenLastCalledWith({ creator: { values: ['Zoë'] } });
                await type('Zora', 'insertReplacementText');
                expect(onChange).toHaveBeenLastCalledWith({ creator: { values: ['Zoë', 'Zora'] } });
                expect(typeBox('creator').value).toBe('');
            } finally {
                vi.useRealTimers();
            }
        });

        it('takes back what was typed on Escape, before that closes the filters', () => {
            panel.land([field('creator', 'text', ...many(50))]);
            button('creator', 'library_type_value').click();
            const closes = vi.fn();
            panel.root.addEventListener('keydown', closes);
            const press = () => typeBox('creator').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            typeBox('creator').value = 'zo';
            press();
            typeBox('creator').dispatchEvent(new Event('change'));
            expect(typeBox('creator').value).toBe('');
            expect(onChange).not.toHaveBeenCalled();
            expect(closes).not.toHaveBeenCalled();
            press();
            expect(closes).toHaveBeenCalledTimes(1);
        });

        it('says so when nothing could be, with a way to try again', () => {
            panel.setLoading();
            panel.setUncounted(['kind', 'tags'], true);
            expect(skeleton().hidden).toBe(true);
            expect(status().textContent).toContain('library_counts_failed');
            status().querySelector('button').click();
            expect(onRetry).toHaveBeenCalledTimes(1);
        });
    });

    it('asks for the type of file, tags and what it shows, not for ranges', () => {
        panel.land([field('collection', 'text', ['a', 1]), { name: 'plates', type: 'number' }]);
        expect(panel.needed()).toEqual(['kind', 'tags', 'collection']);
    });

    it('leaves out what nothing has any more only as it opens again', () => {
        panel.land([field('collection', 'text', ['a', 1], ['b', 1]), field('creator', 'text', ['Ana', 1]), field('credit', 'text', ['X', 1])]);
        box('credit', 'X').click();
        panel.land([field('collection', 'text', ['a', 1]), field('creator', 'text'), field('credit', 'text')]);
        expect(options('collection')).toEqual(['a1', 'b0']);
        expect(options('creator')).toEqual(['Ana0']);
        panel.tidy();
        expect(order()).toEqual(['modified', 'collection', 'credit']);
        expect(options('collection')).toEqual(['a1']);
        expect(options('credit')).toEqual(['X0']);
        panel.reset();
        expect(order()).toEqual(['modified']);
    });
});
