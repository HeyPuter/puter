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

import { createServer, type Server } from 'node:http';
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import { setupPuterTestEnv, type PuterTestEnv } from '../../../../testUtil.js';

const PUBLISHED_MAX_PARTS = 1500;
const PUBLISHED_MAX_BYTES = 128 * 1024 * 1024;

const OLLAMA_MODEL = 'ollama:ollama/files';
const CLAUDE_MODEL = 'claude-haiku-4-5';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface UpstreamCall {
    method: string;
    url: string;
    bytes: number;
    /** The request body, unless it is too large to be worth keeping. */
    body: string;
}

const MAX_KEPT_BODY_BYTES = 64 * 1024;

let upstream: Server;
let env: PuterTestEnv;
let previousAnthropicBaseUrl: string | undefined;
const upstreamCalls: UpstreamCall[] = [];
let fileCounter = 0;

const chatCompletion = JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 0,
    model: 'files',
    choices: [
        {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
        },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

const anthropicMessage = JSON.stringify({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-4-5-20251001',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
});

beforeAll(async () => {
    upstream = createServer((req, res) => {
        if (req.url === '/api/tags') {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ models: [{ name: 'files' }] }));
            return;
        }
        let bytes = 0;
        const kept: Buffer[] = [];
        req.on('data', (chunk: Buffer) => {
            bytes += chunk.byteLength;
            if (bytes <= MAX_KEPT_BODY_BYTES) kept.push(chunk);
        });
        req.once('end', () => {
            upstreamCalls.push({
                method: req.method ?? '',
                url: req.url ?? '',
                bytes,
                body:
                    bytes <= MAX_KEPT_BODY_BYTES
                        ? Buffer.concat(kept).toString('utf8')
                        : '',
            });
            res.setHeader('Content-Type', 'application/json');
            if (req.url?.startsWith('/v1/files') && req.method === 'POST') {
                res.end(
                    JSON.stringify({
                        id: `file_${++fileCounter}`,
                        type: 'file',
                        filename: 'f',
                        mime_type: 'image/png',
                        size_bytes: bytes,
                        created_at: new Date(0).toISOString(),
                    }),
                );
                return;
            }
            if (req.url?.startsWith('/v1/files')) {
                res.end(JSON.stringify({ id: 'file_x', type: 'file_deleted' }));
                return;
            }
            if (req.url?.startsWith('/v1/messages')) {
                res.end(anthropicMessage);
                return;
            }
            res.end(chatCompletion);
        });
    });
    await new Promise<void>((resolve) =>
        upstream.listen(0, '127.0.0.1', resolve),
    );
    const port = (upstream.address() as { port: number }).port;
    previousAnthropicBaseUrl = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
    env = await setupPuterTestEnv({
        unlimitedMetering: true,
        providers: {
            claude: { apiKey: 'k' },
            ollama: { apiBaseUrl: `http://127.0.0.1:${port}` },
        },
    } as never);
    await vi.waitFor(async () => {
        const models = await env.server.drivers.aiChat.models();
        expect(models.some((m) => m.id === OLLAMA_MODEL)).toBe(true);
    });
}, 120_000);

afterAll(async () => {
    await env?.shutdown();
    upstream?.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    if (previousAnthropicBaseUrl === undefined) {
        delete process.env.ANTHROPIC_BASE_URL;
    } else {
        process.env.ANTHROPIC_BASE_URL = previousAnthropicBaseUrl;
    }
});

afterEach(() => {
    upstreamCalls.length = 0;
    vi.restoreAllMocks();
});

const writePng = async (
    bytes: number,
    contentType: string | undefined = 'image/png',
): Promise<string> => {
    const user = await env.server.stores.user.getByUsername(
        env.users.user.username,
    );
    const path = `/${env.users.user.username}/Desktop/f${++fileCounter}.png`;
    const body = Buffer.alloc(bytes, 7);
    PNG_MAGIC.copy(body);
    await env.server.services.fs.write(user!.id, {
        fileMetadata: { path, size: bytes, contentType },
        fileContent: body,
    });
    return path;
};

const countObjectReads = () =>
    vi.spyOn(env.server.stores.s3Object, 'getObjectStream');

const chat = async (model: string, paths: string[]) => {
    const res = await fetch(new URL('/drivers/call', env.apiOrigin), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.users.user.apiToken}`,
            Origin: env.apiOrigin,
        },
        body: JSON.stringify({
            interface: 'puter-chat-completion',
            service: 'ai-chat',
            method: 'complete',
            args: {
                model,
                max_tokens: 4,
                messages: [
                    {
                        role: 'user',
                        content: [
                            { type: 'text', text: 'describe these' },
                            ...paths.map((puter_path) => ({
                                type: 'file',
                                puter_path,
                            })),
                        ],
                    },
                ],
            },
        }),
    });
    const body = (await res.json()) as { success?: boolean; code?: string };
    return { status: res.status, body };
};

const posts = () => upstreamCalls.filter((call) => call.method === 'POST');

const sentFileBytes = (model: string) =>
    posts()
        .filter((call) =>
            model === CLAUDE_MODEL
                ? call.url.startsWith('/v1/files')
                : call.url.includes('/chat/completions'),
        )
        .reduce((sum, call) => sum + call.bytes, 0);

const repeat = (path: string, times: number) =>
    Array.from({ length: times }, () => path);

describe.each([
    { name: 'inlined data URLs', model: OLLAMA_MODEL },
    { name: 'the Claude Files API', model: CLAUDE_MODEL },
])('Puter file parts in one chat request, through $name', ({ model }) => {
    it('refuses more parts than the cap before reading a file or calling the model', async () => {
        const path = await writePng(64);
        const reads = countObjectReads();

        const { status, body } = await chat(
            model,
            repeat(path, PUBLISHED_MAX_PARTS + 1),
        );

        expect(status).toBe(400);
        expect(body.code).toBe('bad_request');
        expect(reads).not.toHaveBeenCalled();
        expect(posts()).toEqual([]);
    });

    it('refuses parts whose combined size passes the cap before reading a file or calling the model', async () => {
        const full = await writePng(5_000_000);
        const rest = await writePng(PUBLISHED_MAX_BYTES - 26 * 5_000_000 + 1);
        const reads = countObjectReads();

        const { status, body } = await chat(model, [
            ...repeat(full, 26),
            rest,
        ]);

        expect(status).toBe(413);
        expect(body.code).toBe('input_too_large');
        expect(reads).not.toHaveBeenCalled();
        expect(posts()).toEqual([]);
    });

    it('reads and sends every part when their combined size is exactly the cap', async () => {
        const full = await writePng(5_000_000);
        const rest = await writePng(PUBLISHED_MAX_BYTES - 26 * 5_000_000);
        const reads = countObjectReads();

        const { status, body } = await chat(model, [
            ...repeat(full, 26),
            rest,
        ]);

        expect(status).toBe(200);
        expect(body.success).toBe(true);
        expect(reads).toHaveBeenCalledTimes(27);
        expect(sentFileBytes(model)).toBeGreaterThanOrEqual(PUBLISHED_MAX_BYTES);
    }, 60_000);

    it('does not read past the size a file was counted at', async () => {
        const path = await writePng(64);
        const entry = await env.server.stores.fsEntry.getEntryByPath(path);
        const s3 = env.server.stores.s3Object;
        const grown = Buffer.alloc(4_000_000, 7);
        PNG_MAGIC.copy(grown);
        await s3.uploadFromServer(
            {
                bucket: s3.resolveBucket(entry!.bucket),
                objectKey: entry!.uuid,
                contentType: 'image/png',
                body: grown,
            },
            s3.resolveRegion(entry!.bucketRegion),
        );

        const { status } = await chat(model, repeat(path, 3));

        expect(status).toBe(200);
        expect(sentFileBytes(model)).toBeLessThan(grown.byteLength);
    });
});

it('reads and sends as many parts as the cap allows', async () => {
    const path = await writePng(64);
    const reads = countObjectReads();

    const { status, body } = await chat(
        OLLAMA_MODEL,
        repeat(path, PUBLISHED_MAX_PARTS),
    );

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(reads).toHaveBeenCalledTimes(PUBLISHED_MAX_PARTS);
    expect(posts()).toHaveLength(1);
    expect(sentFileBytes(OLLAMA_MODEL)).toBeGreaterThan(
        PUBLISHED_MAX_PARTS * 64,
    );
}, 60_000);

// A file uploaded without a type is stored as `application/octet-stream`.
describe('a PNG stored with the generic type, in a chat request', () => {
    it('reaches a model that takes inlined files as an image', async () => {
        const path = await writePng(64, 'application/octet-stream');

        expect((await chat(OLLAMA_MODEL, [path])).status).toBe(200);

        const call = posts().find((c) => c.url.includes('/chat/completions'));
        const { messages } = JSON.parse(call!.body);
        expect(messages.at(-1).content[1]).toMatchObject({
            type: 'image_url',
            image_url: {
                url: expect.stringMatching(/^data:image\/png;base64,iVBOR/),
            },
        });
    });

    it('reaches Claude as an image', async () => {
        const path = await writePng(64, 'application/octet-stream');

        expect((await chat(CLAUDE_MODEL, [path])).status).toBe(200);

        const upload = posts().find((c) => c.url.startsWith('/v1/files'));
        expect(upload!.body).toContain('Content-Type: image/png');
        const call = posts().find((c) => c.url.startsWith('/v1/messages'));
        const { messages } = JSON.parse(call!.body);
        expect(messages.at(-1).content[1]).toMatchObject({
            type: 'image',
            source: { type: 'file' },
        });
    });
});
