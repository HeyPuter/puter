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

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventClient } from '../clients/event/EventClient';
import { lookUpSignInOptions } from './signInOptions.js';

afterEach(() => {
    vi.useRealTimers();
});

describe('lookUpSignInOptions', () => {
    it('stops waiting for a listener that never answers', async () => {
        vi.useFakeTimers();
        const events = {
            emitAndWait: () => new Promise(() => {}),
        } as unknown as EventClient;
        const answer = lookUpSignInOptions(events, 'a@corp.example');
        await vi.advanceTimersByTimeAsync(2000);
        await expect(answer).resolves.toEqual({ sso: null });
    });

    it('ignores what a listener sets after the deadline', async () => {
        vi.useFakeTimers();
        const events = {
            emitAndWait: (_key: string, event: { sso: unknown }) =>
                new Promise<void>((resolve) => {
                    setTimeout(() => {
                        event.sso = {
                            provider: 'okta',
                            label: 'Okta',
                            required: true,
                        };
                        resolve();
                    }, 5000);
                }),
        } as unknown as EventClient;
        const answer = lookUpSignInOptions(events, 'a@corp.example');
        await vi.advanceTimersByTimeAsync(6000);
        await expect(answer).resolves.toEqual({ sso: null });
    });
});
