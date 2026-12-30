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
import { createCountsLoader } from './countsLoader.js';

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('counts loader', () => {
    let asked, answers, onTotal, onFields, onUncounted, loader;
    /** Answers the oldest request for `fields`. */
    const answer = async (fields, reply) => {
        const at = asked.findIndex(params => JSON.stringify(params.fields) === JSON.stringify(fields));
        asked.splice(at, 1);
        const [{ resolve, reject }] = answers.splice(at, 1);
        if ( reply instanceof Error ) reject(reply);
        else resolve(reply);
        await settle();
    };
    const field = (name, ...values) => ({ name, type: 'text', values: values.map(value => ({ value, count: 1 })) });

    beforeEach(() => {
        asked = [];
        answers = [];
        onTotal = vi.fn();
        onFields = vi.fn();
        onUncounted = vi.fn();
        loader = createCountsLoader({
            count: params => new Promise((resolve, reject) => {
                asked.push(params);
                answers.push({ resolve, reject });
            }),
            onTotal,
            onFields,
            onUncounted,
        });
    });

    it('asks for the total apart from the fields, so neither waits for the other', async () => {
        loader.start({ query: 'boat' }, { total: true, fields: ['kind'] });
        expect(asked).toEqual([{ query: 'boat', fields: [] }, { query: 'boat' }]);
        await answer([], { total: 7, fields: [] });
        expect(onTotal).toHaveBeenCalledWith(7);
        expect(onFields).not.toHaveBeenCalled();
        await answer(undefined, { fields: [field('kind', 'image')] });
        expect(onFields).toHaveBeenCalledWith([field('kind', 'image')]);
        expect(onUncounted).toHaveBeenCalledWith([], null);
        expect(asked).toEqual([]);
    });

    it('asks once more for what was left out, and names what is still missing', async () => {
        loader.start({}, { total: false, fields: ['kind', 'tags', 'department'] });
        await answer(undefined, { fields: [field('kind', 'image')] });
        expect(asked).toEqual([{ fields: ['tags', 'department'] }]);
        await answer(['tags', 'department'], { fields: [field('tags', 'sea')] });
        expect(onFields).toHaveBeenLastCalledWith([field('tags', 'sea')]);
        expect(onUncounted).toHaveBeenCalledWith(['department'], null);
    });

    it('asks for ten at a time', async () => {
        const names = Array.from({ length: 12 }, (_, i) => `f${i}`);
        loader.start({}, { total: false, fields: names });
        await answer(undefined, { fields: [] });
        expect(asked[0].fields).toHaveLength(10);
        await answer(names.slice(0, 10), { fields: [] });
        expect(asked[0].fields).toEqual(['f10', 'f11']);
    });

    it('drops the answers to an older search', async () => {
        loader.start({ query: 'b' }, { total: true, fields: ['kind'] });
        const old = [...answers];
        asked = [];
        answers = [];
        loader.start({ query: 'bo' }, { total: true, fields: null });
        old[0].resolve({ total: 99, fields: [] });
        old[1].resolve({ fields: [] });
        await settle();
        expect(onTotal).not.toHaveBeenCalled();
        expect(onUncounted).not.toHaveBeenCalled();
        expect(asked).toEqual([{ query: 'bo', fields: [] }]);
        loader.stop();
        await answer([], { total: 3, fields: [] });
        expect(onTotal).not.toHaveBeenCalled();
    });

    it('says when a total took too long, or nothing could be counted', async () => {
        loader.start({}, { total: true, fields: ['kind'] });
        await answer([], { fields: [] });
        expect(onTotal).toHaveBeenCalledWith(null);
        const error = new Error('down');
        await answer(undefined, error);
        expect(onUncounted).toHaveBeenCalledWith(['kind'], error);
    });
});
