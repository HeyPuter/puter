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

import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';

import type { Actor } from '../../../core/actor.js';
import type { PuterServer } from '../../../server.js';
import { setupTestServer } from '../../../testUtil.js';
import { withAiCostFactor } from '../../../util/aiCostFactor.js';
import { BytePlusImageProvider } from '../providers/byteplus/image/BytePlusImageProvider.js';
import { OpenAiImageProvider } from '../providers/openai/image/OpenAiImageProvider.js';
import { OpenAISpeechToTextProvider } from '../providers/openai/speechToText/OpenAISpeechToTextProvider.js';
import { TogetherImageProvider } from '../providers/together/image/TogetherImageProvider.js';
import { TogetherVideoProvider } from '../providers/together/video/TogetherVideoProvider.js';
import { XAIImageProvider } from '../providers/xai/image/XAIImageProvider.js';
import { withTestActor } from '../shared/integrationTestUtil.js';

const AUDIO =
    'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';

let server: PuterServer;
let actor: Actor;

beforeAll(async () => {
    server = await setupTestServer({ unlimitedMetering: true } as never);
    const user = await server.stores.user.create({
        username: 'media-create-once',
        uuid: '0c6f2a1e-8b5d-4e1f-a7c3-2d9e4b6f8a10',
        password: null,
        email: 'media-create-once@test.local',
        requires_email_confirmation: false,
    });
    actor = {
        user: {
            id: user.id,
            uuid: user.uuid,
            username: user.username,
            email: user.email ?? null,
            email_confirmed: true,
        } as Actor['user'],
    };
});

afterAll(async () => {
    await server?.shutdown();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const metering = (kind: string) =>
    withAiCostFactor(server.services.metering, server.clients.event, kind);

type Answer = () => Promise<Response>;

const answer =
    (body: unknown, status = 200): Answer =>
    async () =>
        Response.json(body, { status });

const connectionReset: Answer = () =>
    Promise.reject(
        Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error('socket hang up'), {
                code: 'ECONNRESET',
            }),
        }),
    );

const vendorUnavailable = answer({ error: { message: 'unavailable' } }, 503);

interface MediaCreate {
    name: string;
    origin: string;
    createPath: string;
    accepted: Answer;
    poll?: Answer;
    run: () => Promise<unknown>;
}

const CREATES: MediaCreate[] = [
    {
        name: 'OpenAI image generation',
        origin: 'https://api.openai.com',
        createPath: '/v1/images/generations',
        accepted: answer({
            data: [{ b64_json: 'iVBORw0KGgo=' }],
            usage: {
                input_tokens: 10,
                output_tokens: 100,
                input_tokens_details: { text_tokens: 10, image_tokens: 0 },
            },
        }),
        run: () =>
            new OpenAiImageProvider(
                { apiKey: 'test-key' },
                metering('ai-image'),
            ).generate({ prompt: 'a red dot' }),
    },
    {
        name: 'xAI image generation',
        origin: 'https://api.x.ai',
        createPath: '/v1/images/generations',
        accepted: answer({ data: [{ url: 'https://xai.test/out.png' }] }),
        run: () =>
            new XAIImageProvider(
                { apiKey: 'test-key' },
                metering('ai-image'),
            ).generate({ prompt: 'a red dot' }),
    },
    {
        name: 'BytePlus image generation',
        origin: 'https://ark.ap-southeast.bytepluses.com',
        createPath: '/api/v3/images/generations',
        accepted: answer({ data: [{ url: 'https://byteplus.test/out.jpeg' }] }),
        run: () =>
            new BytePlusImageProvider(
                { apiKey: 'test-key' },
                metering('ai-image'),
            ).generate({ prompt: 'a red dot' }),
    },
    {
        name: 'Together image generation',
        origin: 'https://api.together.xyz',
        createPath: '/v1/images/generations',
        accepted: answer({ data: [{ url: 'https://together.test/out.png' }] }),
        run: () =>
            new TogetherImageProvider(
                { apiKey: 'test-key' },
                metering('ai-image'),
            ).generate({ prompt: 'a red dot' }),
    },
    {
        name: 'OpenAI transcription',
        origin: 'https://api.openai.com',
        createPath: '/v1/audio/transcriptions',
        accepted: answer({
            text: 'hello',
            usage: { type: 'duration', seconds: 1 },
        }),
        run: () =>
            new OpenAISpeechToTextProvider(
                {
                    stores: server.stores,
                    fs: server.services.fs,
                    metering: metering('ai-speech2txt'),
                },
                { apiKey: 'test-key' },
            ).transcribe({ file: AUDIO }),
    },
    {
        name: 'Together video generation',
        origin: 'https://api.together.xyz',
        createPath: '/v2/videos',
        accepted: answer({ id: 'job-1', status: 'queued' }),
        poll: answer({
            id: 'job-1',
            status: 'completed',
            outputs: { video_url: 'https://together.test/out.mp4' },
        }),
        run: () =>
            new TogetherVideoProvider(
                { apiKey: 'test-key' },
                metering('ai-video'),
                { stores: server.stores, fs: server.services.fs },
            ).generate({ prompt: 'a red ball' }),
    },
];

const stubVendor = (target: MediaCreate, creates: Answer[]) => {
    let sent = 0;
    vi.stubGlobal(
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : input);
            const method =
                init?.method ??
                (input instanceof Request ? input.method : 'GET');
            if (url.origin !== target.origin) {
                throw new Error(`unexpected request to ${url.origin}`);
            }
            if (method === 'POST' && url.pathname === target.createPath) {
                const next = creates[sent++];
                if (!next) throw new Error(`unexpected create #${sent}`);
                return next();
            }
            if (method === 'GET' && target.poll) return target.poll();
            throw new Error(`unexpected ${method} ${url.pathname}`);
        },
    );
    return () => sent;
};

const meteringRecords = () => [
    vi.spyOn(server.services.metering, 'incrementUsage'),
    vi.spyOn(server.services.metering, 'batchIncrementUsages'),
];

const recorded = (spies: ReturnType<typeof meteringRecords>) =>
    spies.reduce((count, spy) => count + spy.mock.calls.length, 0);

describe.each(CREATES)('$name', (target) => {
    it('sends one create when the connection resets', async () => {
        const creates = stubVendor(target, [connectionReset, target.accepted]);
        const spies = meteringRecords();

        await expect(withTestActor(target.run, actor)).rejects.toMatchObject({
            statusCode: 502,
            legacyCode: 'upstream_failed',
        });

        expect(creates()).toBe(1);
        expect(recorded(spies)).toBe(0);
    });

    it('sends one create when the vendor answers 503', async () => {
        const creates = stubVendor(target, [
            vendorUnavailable,
            target.accepted,
        ]);
        const spies = meteringRecords();

        await expect(withTestActor(target.run, actor)).rejects.toMatchObject({
            status: 503,
        });

        expect(creates()).toBe(1);
        expect(recorded(spies)).toBe(0);
    });

    it('sends one create and meters it when the vendor accepts', async () => {
        const creates = stubVendor(target, [target.accepted]);
        const spies = meteringRecords();

        await expect(withTestActor(target.run, actor)).resolves.toBeTruthy();

        expect(creates()).toBe(1);
        await vi.waitFor(() => expect(recorded(spies)).toBeGreaterThan(0));
    });
});
