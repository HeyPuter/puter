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

import { vi } from 'vitest';
import {
    UNREAD_WARNINGS_REMEMBERED,
    warnUnreadUsageFields,
} from './aiUnreadUsage.js';

let forgets = 0;

const forgetEarlierWarnings = () => {
    const round = forgets++;
    for (let i = 0; i < UNREAD_WARNINGS_REMEMBERED; i++) {
        warnUnreadUsageFields(`forget-${round}-${i}:m`, { n: 1 }, new Set());
    }
};

export const unreadUsageWarnings = async (
    run: () => Promise<unknown>,
): Promise<string[]> => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
        forgetEarlierWarnings();
        warn.mockClear();
        await run();
        return warn.mock.calls
            .flat()
            .map(String)
            .filter((line) => line.includes('is not read by metering'));
    } finally {
        warn.mockRestore();
    }
};
