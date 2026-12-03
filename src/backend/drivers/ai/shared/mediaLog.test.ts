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

import type { EventClient } from '../../../clients/event/EventClient.js';
import type { Actor } from '../../../core/actor.js';
import { runWithContext } from '../../../core/context.js';
import type { PuterServer } from '../../../server.js';
import { setupTestServer } from '../../../testUtil.js';
import { withAiCostFactor } from '../../../util/aiCostFactor.js';
import { loggedParameters, withMediaLog } from './mediaLog.js';

describe('loggedParameters', () => {
    it('summarizes data URIs wherever they sit', () => {
        const uri = 'data:audio/mpeg;base64,AAAA';
        expect(
            loggedParameters({
                file: uri,
                images: [uri, '/alice/a.png'],
                nested: { source: uri },
            }),
        ).toEqual({
            file: `[data URI audio/mpeg, ${uri.length} chars]`,
            images: [
                `[data URI audio/mpeg, ${uri.length} chars]`,
                '/alice/a.png',
            ],
            nested: { source: `[data URI audio/mpeg, ${uri.length} chars]` },
        });
    });

    it('summarizes data URIs in chat message parts', () => {
        const uri = 'data:image/png;base64,AAAA';
        const params = {
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: 'what is this?' },
                        { type: 'image_url', image_url: { url: uri } },
                        { type: 'input_audio', input_audio: { data: uri } },
                    ],
                },
            ],
        };
        const logged = loggedParameters(params) as typeof params;
        const summary = `[data URI image/png, ${uri.length} chars]`;

        expect(logged.messages[0]!.content).toEqual([
            { type: 'text', text: 'what is this?' },
            { type: 'image_url', image_url: { url: summary } },
            { type: 'input_audio', input_audio: { data: summary } },
        ]);
        // A copy, so a later rewrite of the request doesn't reach it.
        expect(logged.messages[0]!.content[0]).not.toBe(
            params.messages[0]!.content[0],
        );
    });

    it('keeps text that starts with data: but is no data URI', () => {
        expect(loggedParameters({ text: 'data: Monday' })).toEqual({
            text: 'data: Monday',
        });
    });

    it('summarizes byte buffers by size', () => {
        expect(
            loggedParameters({
                buffer: Buffer.from('abc'),
                bytes: new Uint8Array(5),
                raw: new ArrayBuffer(7),
            }),
        ).toEqual({
            buffer: '[3 bytes]',
            bytes: '[5 bytes]',
            raw: '[7 bytes]',
        });
    });

    it('keeps text, paths, URLs, numbers, and flags as they are', () => {
        const params = {
            text: 'hello',
            file: { path: '/alice/a.mp3' },
            url: 'https://example.com/a.mp3',
            seconds: 4,
            stream: false,
            missing: null,
        };
        expect(loggedParameters(params)).toEqual(params);
    });

    it('names an unknown media type', () => {
        expect(loggedParameters('data:,hi')).toBe(
            '[data URI unknown, 8 chars]',
        );
    });
});

describe('withMediaLog', () => {
    const actor = { user: { id: 1, uuid: 'u', username: 'alice' } };
    const entry = (parameters: object = { text: 'hi' }) => ({
        kind: 'tts' as const,
        actor: actor as never,
        parameters,
        model: null,
        provider: 'openai',
    });

    it('logs an answered request once, under a fresh completion id', async () => {
        const emit = vi.fn();
        const events = { emit } as unknown as EventClient;

        await expect(
            withMediaLog(events, entry(), async () => 'audio'),
        ).resolves.toBe('audio');
        await withMediaLog(events, entry(), async () => 'audio');

        expect(emit).toHaveBeenCalledTimes(2);
        const [[key, first, meta], [, second]] = emit.mock.calls;
        expect(key).toBe('ai.log.media');
        expect(meta).toEqual({});
        expect(first).toEqual({
            kind: 'tts',
            actor,
            completionId: expect.stringMatching(/^[0-9a-f]{25}$/),
            parameters: { text: 'hi' },
            model_used: null,
            service_used: 'openai',
        });
        expect(second.completionId).not.toBe(first.completionId);
    });

    it('logs the request as it was handed to the provider', async () => {
        const emit = vi.fn();
        const parameters = { text: 'hi' };

        await withMediaLog(
            { emit } as unknown as EventClient,
            entry(parameters),
            async () => {
                parameters.text = 'rewritten';
            },
        );

        expect(emit.mock.calls[0]![1].parameters).toEqual({ text: 'hi' });
    });

    it('logs nothing for a request that fails without a charge', async () => {
        const emit = vi.fn();

        await expect(
            withMediaLog({ emit } as unknown as EventClient, entry(), () =>
                Promise.reject(new Error('Unsupported model: whisper-1')),
            ),
        ).rejects.toThrow('Unsupported model: whisper-1');

        expect(emit).not.toHaveBeenCalled();
    });

    describe('with metering', () => {
        let server: PuterServer;

        beforeAll(async () => {
            server = await setupTestServer();
            // Stop the drain loop so nothing fires mid-assertion.
            await server.stores.meteringBuffer.onServerShutdown();
        });

        afterAll(async () => {
            await server?.shutdown();
        });

        it('logs a request that fails after a charge, then reports the charge', async () => {
            const metering = withAiCostFactor(
                server.services.metering,
                server.clients.event,
                'media-log-test',
            );
            const user = {
                user: {
                    uuid: `media-log-${Math.random().toString(36).slice(2)}`,
                    username: 'media-log',
                },
            } as Actor;
            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                await expect(
                    runWithContext({ actor: user }, () =>
                        withMediaLog(
                            server.clients.event,
                            entry(),
                            async () => {
                                await metering.incrementUsage(
                                    user,
                                    'openai:tts-1:character',
                                    2,
                                    40,
                                );
                                throw new Error('stream broke');
                            },
                        ),
                    ),
                ).rejects.toThrow('stream broke');

                const logged = emit.mock.calls
                    .filter(([key]) => key.startsWith('ai.log.media'))
                    .map(
                        ([key, event]) =>
                            [key, event as { completionId: string }] as const,
                    );
                expect(logged.map(([key]) => key)).toEqual([
                    'ai.log.media',
                    'ai.log.media.cost',
                ]);
                expect(logged[1]![1]).toEqual({
                    completionId: logged[0]![1].completionId,
                    ucents: 40,
                });
            } finally {
                emit.mockRestore();
            }
        });
    });
});
