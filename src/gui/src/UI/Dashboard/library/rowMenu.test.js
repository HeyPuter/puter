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

import { describe, expect, it, vi } from 'vitest';
import { RowMenu } from './rowMenu.js';

describe('the menu open for rows', () => {
    it('is the one asked for last, in whatever order they are ready', () => {
        const menu = new RowMenu();
        const [first, second] = [menu.ask(), menu.ask()];
        expect([second(), first()]).toEqual([true, false]);
    });

    it('closes when another opens, which its own end leaves open', () => {
        const menu = new RowMenu();
        const [closeFirst, closeSecond] = [vi.fn(), vi.fn()];
        const forgetFirst = menu.opened(closeFirst);
        menu.opened(closeSecond);
        forgetFirst();
        expect([closeFirst.mock.calls.length, closeSecond.mock.calls.length]).toEqual([1, 0]);
        menu.close();
        expect(closeSecond).toHaveBeenCalledTimes(1);
    });
});
