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

import { describe } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';

const PHOTOS = 100;
const DEPARTMENTS = ['Library', 'Athletics', 'Law', 'Science'];

describe('file search', () => {
    const library = () => `/${env.users.user.username}/Documents/library`;
    const ask = async (route: string, body: Record<string, unknown>) => {
        const res = await env.request(route, {
            json: { path: library(), ...body },
        });
        return res.json();
    };

    const seed = async (env: BenchEnv) => {
        const { fs, backgroundTasks } = env.server.services;
        const owner = await env.server.stores.user.getByUsername(
            env.users.user.username,
        );
        const paths = Array.from(
            { length: PHOTOS },
            (_, i) => `${library()}/photo-${i}.txt`,
        );
        await fs.mkdir(owner!.id, { path: library() });
        for (const path of paths) {
            await fs.write(owner!.id, {
                fileMetadata: { path, size: 1, contentType: 'text/plain' },
                fileContent: 'x',
            });
        }
        for (const [d, department] of DEPARTMENTS.entries()) {
            await env.request('/fs/metadata/set', {
                json: {
                    paths: paths.filter((_, i) => i % 4 === d),
                    changes: { department, year: 2020 + d },
                },
            });
        }
        // Every photo has to be in the index before the first run.
        for (let tries = 0; tries < 20; tries++) {
            await backgroundTasks.sweep();
            const { total, indexing } = await ask('/fs/search/counts', {
                where: { department: DEPARTMENTS },
                fields: [],
            });
            if (!indexing && total === PHOTOS) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error('the library was not indexed in time');
    };

    const env = useBenchEnv({
        config: { fileLibrary: { metadata: true } } as never,
        seed,
    });

    env.scenario('search by word and filter', async () => {
        await ask('/fs/search', {
            query: 'photo',
            where: { department: 'Library' },
        });
    });

    env.scenario('count matches by the fields in use', async () => {
        await ask('/fs/search/counts', {
            query: 'photo',
            where: { department: 'Library' },
        });
    });

    env.scenario('suggest field names while typing', async () => {
        await ask('/fs/search/counts', { fieldPrefix: 'dep' });
    });

    env.scenario('suggest values while typing', async () => {
        await ask('/fs/search/counts', {
            fields: ['department'],
            valuePrefix: 'l',
        });
    });
});
