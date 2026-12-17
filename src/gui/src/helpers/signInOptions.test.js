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
import { lookUpSso } from './signInOptions.js';

const json = (status, data) => new Response(JSON.stringify(data), { status });
const ask = (fetchImpl, opts = {}) => lookUpSso('someone@corp.example', { origin: 'https://puter.test', fetchImpl, ...opts });

describe('lookUpSso', () => {
    it('asks about the address and returns the provider it has to use', async () => {
        const fetchImpl = vi.fn(async () => json(200, { sso: { provider: 'okta', label: 'Okta', required: true, extra: 1 } }));
        expect(await ask(fetchImpl)).toEqual({ provider: 'okta', label: 'Okta', required: true });
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe('https://puter.test/auth/sign-in-options');
        expect(init.method).toBe('POST');
        expect(JSON.parse(init.body)).toEqual({ email: 'someone@corp.example' });
    });

    it('names a provider that has no label by its id, and requires only on true', async () => {
        const fetchImpl = async () => json(200, { sso: { provider: 'okta', required: 'yes' } });
        expect(await ask(fetchImpl)).toEqual({ provider: 'okta', label: 'okta', required: false });
    });

    it.each([
        ['no provider', async () => json(200, { sso: null })],
        ['a malformed answer', async () => json(200, { sso: { provider: '' } })],
        ['a refusal', async () => json(429, { sso: { provider: 'okta' } })],
        ['a body that is not JSON', async () => new Response('<html>', { status: 200 })],
        ['a failed request', async () => {
            throw new Error('offline');
        }],
    ])('answers null for %s', async (_name, fetchImpl) => {
        expect(await ask(fetchImpl)).toBeNull();
    });

    it('gives up on a slow answer', async () => {
        const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
        expect(await ask(fetchImpl, { timeoutMs: 5 })).toBeNull();
    });
});
