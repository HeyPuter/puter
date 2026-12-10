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
 * Puter is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with Puter. If not, see <https://www.gnu.org/licenses/>.
 */

import { type Mock, vi } from 'vitest';
import { withTestActor } from '../../../shared/integrationTestUtil.js';
import type { IChatProvider } from '../types.js';

/**
 * The unread-usage-field warnings a non-streamed completion logs when the
 * vendor SDK's `create` mock answers with `usage`.
 */
export const unreadWarningsFor = async (
    createMock: Mock,
    provider: Pick<IChatProvider, 'complete'>,
    model: string,
    usage: object,
): Promise<string[]> => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    createMock.mockResolvedValueOnce({
        choices: [
            {
                message: { content: 'hi', role: 'assistant' },
                finish_reason: 'stop',
            },
        ],
        usage,
    });
    await withTestActor(() =>
        provider.complete({
            model,
            messages: [{ role: 'user', content: 'hi' }],
        }),
    );
    return warn.mock.calls
        .flat()
        .map(String)
        .filter((line) => line.includes('is not read by metering'));
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Serves vendor usage fixtures through proxies that record each field path
 * read. The proxies enumerate no keys, so a walk over every field (the
 * unread-field warning) records nothing and only direct reads count.
 */
export const usageReadRecorder = () => {
    const read = new Set<string>();
    const serve = (value: Record<string, unknown>, prefix = ''): object =>
        new Proxy(
            {},
            {
                get: (_target, key) => {
                    if (typeof key !== 'string') return undefined;
                    read.add(prefix + key);
                    const field = value[key];
                    if (Array.isArray(field)) {
                        return field.map((item) =>
                            isRecord(item)
                                ? serve(item, `${prefix}${key}[].`)
                                : item,
                        );
                    }
                    return isRecord(field)
                        ? serve(field, `${prefix}${key}.`)
                        : field;
                },
                has: (_target, key) => {
                    if (typeof key === 'string') read.add(prefix + key);
                    return key in value;
                },
                ownKeys: () => [],
            },
        );
    return {
        serve: (fixture: Record<string, unknown>) => serve(fixture),
        /** Paths read, without those read only on the way to a nested one. */
        reads: (): string[] =>
            [...read]
                .filter(
                    (path) =>
                        ![...read].some(
                            (other) =>
                                other.startsWith(`${path}.`) ||
                                other.startsWith(`${path}[].`),
                        ),
                )
                .sort(),
    };
};
