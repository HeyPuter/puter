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

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
    scriptedHttp2Upstream,
    type ScriptedUpstream,
} from '../../../../testFixtures/scriptedUpstream.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../../../testUtil.js';
import { settleWithin } from '../../../../util/concurrency.js';
import pollyPriceList from './textToSpeech/fixtures/us-west-2.json';

const { TIMEOUT_MS } = vi.hoisted(() => ({ TIMEOUT_MS: 1000 }));

vi.mock('../../interfaces/textToSpeech/common.js', async (original) => ({
    ...(await original<
        typeof import('../../interfaces/textToSpeech/common.js')
    >()),
    TTS_UPSTREAM_TIMEOUT_MS: TIMEOUT_MS,
}));

// More calls at once than a free account may run, and too few to reach its
// rate limit.
const BURST = 6;
const ENDPOINT_ENV = 'AWS_ENDPOINT_URL_POLLY';
const SYNTHESIZE = {
    interface: 'puter-tts',
    method: 'synthesize',
    args: { text: 'hello', voice: 'Joanna' },
};

/**
 * A request AWS takes and never answers ends at its timeout, so it stops
 * counting against the caller's concurrency cap.
 */
describe('a stalled AWS call over /drivers/call', () => {
    const realFetch = globalThis.fetch;
    const configuredEndpoint = process.env[ENDPOINT_ENV];
    let polly: ScriptedUpstream<unknown>;
    let env: PuterTestEnv;

    beforeAll(async () => {
        polly = await scriptedHttp2Upstream();
        process.env[ENDPOINT_ENV] = polly.url;
        // Polly is priced from AWS's public price list; serve the recording.
        vi.stubGlobal(
            'fetch',
            (input: string | URL | Request, init?: RequestInit) =>
                String(input instanceof Request ? input.url : input).endsWith(
                    '/AmazonPolly/current/us-west-2/index.json',
                )
                    ? Promise.resolve(Response.json(pollyPriceList))
                    : realFetch(input, init),
        );
        env = await setupPuterTestEnv({
            providers: {
                'aws-polly': {
                    aws: {
                        access_key: 'AKIA-TEST',
                        secret_key: 'secret',
                        region: 'us-west-2',
                    },
                },
            },
        } as never);
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
        await polly?.close();
        vi.unstubAllGlobals();
        if (configuredEndpoint === undefined) delete process.env[ENDPOINT_ENV];
        else process.env[ENDPOINT_ENV] = configuredEndpoint;
    });

    const synthesize = async (signal: AbortSignal) => {
        const response = await realFetch(
            new URL('/drivers/call', env.apiOrigin),
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${env.users.user.apiToken}`,
                    Origin: env.apiOrigin,
                },
                body: JSON.stringify(SYNTHESIZE),
                signal,
            },
        );
        return {
            status: response.status,
            body: (await response.json()) as {
                code?: string;
                message?: string;
            },
        };
    };

    it('holds a slot while it is pending and gives it back at the timeout', async () => {
        const hangUp = new AbortController();
        try {
            const burst = Promise.all(
                Array.from({ length: BURST }, () => synthesize(hangUp.signal)),
            );
            // Never settling fails here, not at the test's own timeout.
            expect(
                await settleWithin(burst, 10_000),
                'every call in the burst settled',
            ).toBe(true);
            const outcomes = await burst;
            const refused = outcomes.filter((o) => o.status === 429);
            const admitted = outcomes.filter((o) => o.status !== 429);
            // The stalled calls held every slot while they were pending.
            expect(refused.length).toBeGreaterThan(0);
            for (const { body } of refused) {
                expect(body.message).toContain('Too many concurrent requests');
            }
            expect(admitted.length).toBeGreaterThan(0);
            for (const outcome of admitted) {
                expect(outcome).toMatchObject({
                    status: 504,
                    body: { code: 'upstream_timeout' },
                });
            }

            // With the burst over, the next call is admitted again.
            expect((await synthesize(hangUp.signal)).status).toBe(504);
        } finally {
            hangUp.abort();
        }
    }, 30_000);
});
