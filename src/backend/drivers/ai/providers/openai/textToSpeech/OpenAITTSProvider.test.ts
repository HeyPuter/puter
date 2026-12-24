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

/**
 * Offline unit tests for OpenAITTSProvider.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock redis) and
 * constructs OpenAITTSProvider directly against the live wired
 * `MeteringService` so the recording side runs end-to-end. The OpenAI SDK is
 * mocked at the module boundary — that's the real network egress point. The
 * companion integration test (OpenAITTSProvider.integration.test.ts) covers the
 * real API.
 */

import { Readable } from 'node:stream';
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
    type MockInstance,
} from 'vitest';

import { makeActor } from '../../../../../core/actor.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import { withAiCostFactor } from '../../../../../util/aiCostFactor.js';
import { unreadUsageWarnings } from '../../../../../util/aiUnreadUsageTestUtil.js';
import { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import {
    readStreamResult,
    withTestActor,
} from '../../../shared/integrationTestUtil.js';
import { TTS_UPSTREAM_TIMEOUT_MS } from '../../../interfaces/textToSpeech/common.js';
import { OpenAITTSProvider } from './OpenAITTSProvider.js';
import { OPENAI_TTS_COSTS, OPENAI_TTS_TOKEN_COSTS } from './costs.js';

// ── OpenAI SDK mock ─────────────────────────────────────────────────

const { speechCreateMock, openAICtor } = vi.hoisted(() => ({
    speechCreateMock: vi.fn(),
    openAICtor: vi.fn(),
}));

vi.mock('openai', () => {
    const OpenAICtor = vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
        opts: unknown,
    ) {
        openAICtor(opts);
        this.audio = { speech: { create: speechCreateMock } };
        // Sibling providers in the same PuterServer poke other namespaces
        // during boot — keep them happy with stubs.
        this.chat = { completions: { create: vi.fn() } };
        this.images = { generate: vi.fn() };
    });
    // Two consumer shapes coexist in the codebase:
    //   - `import OpenAI from 'openai'; new OpenAI(...)`   (TTS provider)
    //   - `import openai from 'openai'; new openai.OpenAI(...)` (Ollama chat)
    // The default export has to satisfy both, so attach `.OpenAI` onto
    // the constructor itself before returning.
    (OpenAICtor as unknown as { OpenAI: unknown }).OpenAI = OpenAICtor;
    return { OpenAI: OpenAICtor, default: OpenAICtor };
});

// ── Test harness ────────────────────────────────────────────────────

let server: PuterServer;
let admitSpy: MockInstance<MeteringService['reserveCreditsIfAffordable']>;
let incrementUsageSpy: MockInstance<MeteringService['incrementUsage']>;

beforeAll(async () => {
    server = await setupTestServer();
});

afterAll(async () => {
    await server?.shutdown();
});

/** Metering as `TTSDriver` hands it to its providers. */
const aiMetering = () =>
    withAiCostFactor(server.services.metering, server.clients.event, 'ai-tts');

const makeProvider = () =>
    new OpenAITTSProvider(aiMetering(), { apiKey: 'test-key' });

// The SDK resolves `audio.speech.create` with the raw fetch Response.
const mockAudioResponse = (bytes = 'opus-audio') => new Response(bytes);

beforeEach(() => {
    speechCreateMock.mockReset();
    openAICtor.mockReset();
    admitSpy = vi.spyOn(server.services.metering, 'reserveCreditsIfAffordable');
    incrementUsageSpy = vi.spyOn(server.services.metering, 'incrementUsage');
});

afterEach(() => {
    vi.restoreAllMocks();
});

// ── Construction ────────────────────────────────────────────────────

describe('OpenAITTSProvider construction', () => {
    it('constructs the OpenAI SDK with the key and the TTS timeout, no retries', () => {
        makeProvider();
        expect(openAICtor).toHaveBeenCalledTimes(1);
        expect(openAICtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            timeout: TTS_UPSTREAM_TIMEOUT_MS,
            maxRetries: 0,
        });
    });
});

// ── Voice / engine catalog ──────────────────────────────────────────

describe('OpenAITTSProvider catalog', () => {
    it('lists every documented voice with provider=openai and supported_models', async () => {
        const provider = makeProvider();
        const voices = await provider.listVoices();
        expect(voices.length).toBeGreaterThan(0);
        for (const voice of voices) {
            expect(voice.provider).toBe('openai');
            expect(voice.supported_models).toContain('gpt-4o-mini-tts');
        }
        // Default voice id is present.
        expect(voices.find((v) => v.id === 'alloy')).toBeDefined();
    });

    it.each(['ballad', 'cedar', 'marin', 'verse'])(
        'limits %s to gpt-4o-mini-tts',
        async (id) => {
            const provider = makeProvider();
            const voices = await provider.listVoices();
            expect(voices.find((v) => v.id === id)?.supported_models).toEqual([
                'gpt-4o-mini-tts',
            ]);
        },
    );

    it('offers the shared voices on every engine', async () => {
        const provider = makeProvider();
        const voices = await provider.listVoices();
        expect(voices.find((v) => v.id === 'sage')?.supported_models).toEqual([
            'gpt-4o-mini-tts',
            'tts-1',
            'tts-1-hd',
        ]);
    });

    it('lists every documented engine with pricing_per_million_chars', async () => {
        const provider = makeProvider();
        const engines = await provider.listEngines();
        const ids = engines.map((e) => e.id);
        expect(ids).toEqual(
            expect.arrayContaining(['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd']),
        );
        // tts-1-hd is the only model with a different rate.
        const hd = engines.find((e) => e.id === 'tts-1-hd')!;
        expect(hd.pricing_per_million_chars).toBe(30);
    });
});

// ── Reported costs ──────────────────────────────────────────────────

describe('OpenAITTSProvider.getReportedCosts', () => {
    it('mirrors every entry in costs.ts as a per-character line item, plus token lines', () => {
        const provider = makeProvider();
        const reported = provider.getReportedCosts();
        expect(reported).toHaveLength(
            Object.keys(OPENAI_TTS_COSTS).length +
                Object.keys(OPENAI_TTS_TOKEN_COSTS).length * 2,
        );
        for (const [model, ucentsPerUnit] of Object.entries(OPENAI_TTS_COSTS)) {
            expect(reported).toContainEqual({
                usageType: `openai:${model}:character`,
                ucentsPerUnit,
                unit: 'character',
                source: 'driver:aiTts/openai',
            });
        }
        expect(reported).toContainEqual({
            usageType: 'openai:gpt-4o-mini-tts:output:audio',
            ucentsPerUnit: OPENAI_TTS_TOKEN_COSTS['gpt-4o-mini-tts']!.outputAudio,
            unit: 'token',
            source: 'driver:aiTts/openai',
        });
    });
});

// ── test_mode bypass ────────────────────────────────────────────────

describe('OpenAITTSProvider.synthesize test_mode', () => {
    it('returns the canned sample URL without hitting credits or the SDK', async () => {
        const provider = makeProvider();
        const result = await withTestActor(() =>
            provider.synthesize({ text: 'hi', test_mode: true }),
        );
        expect(result).toEqual({
            url: 'https://puter-sample-data.puter.site/tts_example.mp3',
            content_type: 'audio',
        });
        expect(admitSpy).not.toHaveBeenCalled();
        expect(speechCreateMock).not.toHaveBeenCalled();
    });
});

// ── Argument validation ─────────────────────────────────────────────

describe('OpenAITTSProvider.synthesize argument validation', () => {
    it('throws 400 when text is missing or blank', async () => {
        const provider = makeProvider();
        await expect(
            withTestActor(() => provider.synthesize({ text: '' })),
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
            withTestActor(() => provider.synthesize({ text: '   ' })),
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
            withTestActor(() =>
                provider.synthesize({
                    text: undefined as unknown as string,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(speechCreateMock).not.toHaveBeenCalled();
    });

    it('throws 400 when the model is not in the catalog', async () => {
        const provider = makeProvider();
        await expect(
            withTestActor(() =>
                provider.synthesize({ text: 'hi', model: 'tts-fake' }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(speechCreateMock).not.toHaveBeenCalled();
    });

    it.each([
        ['tts-1', 'marin'],
        ['tts-1-hd', 'ballad'],
    ])('throws 400 when %s is asked for the %s voice', async (model, voice) => {
        const provider = makeProvider();
        await expect(
            withTestActor(() =>
                provider.synthesize({ text: 'hi', model, voice }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(speechCreateMock).not.toHaveBeenCalled();
    });

    it('forwards a gpt-4o-mini-tts-only voice on the default model', async () => {
        const provider = makeProvider();
        speechCreateMock.mockResolvedValueOnce(mockAudioResponse());
        await withTestActor(() =>
            provider.synthesize({ text: 'hi', voice: 'marin' }),
        );
        const [sent] = speechCreateMock.mock.calls[0]!;
        expect(sent).toMatchObject({
            model: 'gpt-4o-mini-tts',
            voice: 'marin',
        });
    });

    it('throws 400 when the voice is not in the catalog', async () => {
        const provider = makeProvider();
        await expect(
            withTestActor(() =>
                provider.synthesize({ text: 'hi', voice: 'fake-voice' }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(speechCreateMock).not.toHaveBeenCalled();
    });
});

// ── Credit gate ─────────────────────────────────────────────────────

describe('OpenAITTSProvider.synthesize credit gate', () => {
    it('throws 402 BEFORE hitting OpenAI when actor lacks credits', async () => {
        const provider = makeProvider();
        admitSpy.mockResolvedValueOnce(null);

        await expect(
            withTestActor(() => provider.synthesize({ text: 'hi' })),
        ).rejects.toMatchObject({ statusCode: 402 });
        expect(speechCreateMock).not.toHaveBeenCalled();
    });
    // Concurrent requests read the same balance; the hold is what lets each
    // see the others' spend before it's recorded.
    it('holds the cost while OpenAI runs and releases it afterwards', async () => {
        const provider = makeProvider();
        const actor = makeActor({
            user: { id: 7, uuid: `tts-hold-${Date.now()}`, username: 'hold' },
        });
        const userId = actor.user!.uuid;
        admitSpy.mockImplementation((who, amount, opts) =>
            server.services.metering.reserveCredits(who, amount, opts),
        );
        let heldDuringCall = -1;
        speechCreateMock.mockImplementationOnce(async () => {
            heldDuringCall = await server.stores.creditHold.outstanding(userId);
            return mockAudioResponse();
        });

        const text = 'hold me';
        await readStreamResult(
            await withTestActor(
                () => provider.synthesize({ text, model: 'tts-1' }),
                actor,
            ),
        );

        expect(heldDuringCall).toBe(OPENAI_TTS_COSTS['tts-1'] * text.length);
        await vi.waitFor(async () =>
            expect(await server.stores.creditHold.outstanding(userId)).toBe(0),
        );
    });

    it('releases the hold when OpenAI fails', async () => {
        const provider = makeProvider();
        const actor = makeActor({
            user: { id: 8, uuid: `tts-fail-${Date.now()}`, username: 'fail' },
        });
        admitSpy.mockImplementation((who, amount, opts) =>
            server.services.metering.reserveCredits(who, amount, opts),
        );
        speechCreateMock.mockRejectedValueOnce(new Error('upstream down'));

        await expect(
            withTestActor(() => provider.synthesize({ text: 'hi' }), actor),
        ).rejects.toThrow('upstream down');
        expect(
            await server.stores.creditHold.outstanding(actor.user!.uuid),
        ).toBe(0);
    });
});

// ── Request shape ───────────────────────────────────────────────────

describe('OpenAITTSProvider.synthesize request shape', () => {
    it('forwards model + voice + text and defaults to gpt-4o-mini-tts/alloy', async () => {
        const provider = makeProvider();
        speechCreateMock.mockResolvedValueOnce(mockAudioResponse());

        await withTestActor(() => provider.synthesize({ text: 'hello world' }));

        const sent = speechCreateMock.mock.calls[0]![0];
        expect(sent.model).toBe('gpt-4o-mini-tts');
        expect(sent.voice).toBe('alloy');
        expect(sent.input).toBe('hello world');
        // No optional fields supplied — they should not be on the payload.
        expect('instructions' in sent).toBe(false);
        expect('response_format' in sent).toBe(false);
    });

    it('forwards instructions and response_format when supplied', async () => {
        const provider = makeProvider();
        speechCreateMock.mockResolvedValueOnce(mockAudioResponse());

        await withTestActor(() =>
            provider.synthesize({
                text: 'hi',
                model: 'tts-1-hd',
                voice: 'echo',
                instructions: 'Speak with a warm tone',
                response_format: 'wav',
            }),
        );

        const sent = speechCreateMock.mock.calls[0]![0];
        expect(sent.model).toBe('tts-1-hd');
        expect(sent.voice).toBe('echo');
        expect(sent.instructions).toBe('Speak with a warm tone');
        expect(sent.response_format).toBe('wav');
    });

    it('maps response_format to the matching audio content-type', async () => {
        const provider = makeProvider();
        speechCreateMock.mockResolvedValueOnce(mockAudioResponse());

        const result = (await withTestActor(() =>
            provider.synthesize({
                text: 'hi',
                response_format: 'flac',
            }),
        )) as { stream: Readable; content_type: string; chunked: boolean };

        expect(result.content_type).toBe('audio/flac');
        expect(result.chunked).toBe(true);
        expect(result.stream).toBeInstanceOf(Readable);
    });

    it('falls back to audio/mpeg when response_format is omitted (mp3 default)', async () => {
        const provider = makeProvider();
        speechCreateMock.mockResolvedValueOnce(mockAudioResponse());

        const result = (await withTestActor(() =>
            provider.synthesize({ text: 'hi' }),
        )) as { content_type: string };

        expect(result.content_type).toBe('audio/mpeg');
    });

    it('falls back to audio/mpeg when response_format is an unknown codec', async () => {
        const provider = makeProvider();
        speechCreateMock.mockResolvedValueOnce(mockAudioResponse());

        const result = (await withTestActor(() =>
            provider.synthesize({
                text: 'hi',
                response_format: 'totally-fake-codec',
            }),
        )) as { content_type: string };

        expect(result.content_type).toBe('audio/mpeg');
    });
});

// ── Streaming output ────────────────────────────────────────────────

describe('OpenAITTSProvider.synthesize streaming output', () => {
    it('returns the upstream audio bytes as a readable stream', async () => {
        const provider = makeProvider();
        speechCreateMock.mockResolvedValueOnce(mockAudioResponse('AAA-BBB'));

        const result = (await withTestActor(() =>
            provider.synthesize({ text: 'hi', model: 'tts-1' }),
        )) as { stream: Readable };

        const chunks: Buffer[] = [];
        for await (const chunk of result.stream) {
            chunks.push(chunk as Buffer);
        }
        expect(Buffer.concat(chunks).toString()).toBe('AAA-BBB');
    });
});

// ── Cost reporting & metering ───────────────────────────────────────

describe('OpenAITTSProvider.synthesize metering', () => {
    it('meters character count × per-model ucents for the chosen model', async () => {
        const provider = makeProvider();
        speechCreateMock.mockResolvedValueOnce(mockAudioResponse());

        const text = 'hello';
        await readStreamResult(
            await withTestActor(() =>
                provider.synthesize({
                    text,
                    model: 'tts-1-hd',
                    voice: 'alloy',
                }),
            ),
        );

        // tts-1-hd costs 3000 ucents/char × 5 chars = 15000 ucents.
        const expectedCost = OPENAI_TTS_COSTS['tts-1-hd'] * text.length;
        expect(incrementUsageSpy).toHaveBeenCalledTimes(1);
        const [, usageType, count, cost] = incrementUsageSpy.mock.calls[0]!;
        expect(usageType).toBe('openai:tts-1-hd:character');
        expect(count).toBe(text.length);
        expect(cost).toBe(expectedCost);
    });
});

// ── Token-billed models ─────────────────────────────────────────────

describe('OpenAITTSProvider.synthesize on a token-billed model', () => {
    const audioEvent = (bytes: string) =>
        `data: ${JSON.stringify({
            type: 'speech.audio.delta',
            audio: Buffer.from(bytes).toString('base64'),
        })}\n\n`;
    const doneEvent = (usage: Record<string, number>) =>
        `event: speech.audio.done\r\ndata: ${JSON.stringify({
            type: 'speech.audio.done',
            usage,
        })}\r\n\r\n`;
    // Chunks split anywhere, as the network delivers them.
    const eventResponse = (body: string, chunkSize = 7) =>
        new Response(
            new ReadableStream({
                start(controller) {
                    for (let i = 0; i < body.length; i += chunkSize)
                        controller.enqueue(
                            new TextEncoder().encode(
                                body.slice(i, i + chunkSize),
                            ),
                        );
                    controller.close();
                },
            }),
        );
    let batchIncrementUsagesSpy: MockInstance<
        MeteringService['batchIncrementUsages']
    >;
    beforeEach(() => {
        batchIncrementUsagesSpy = vi.spyOn(
            server.services.metering,
            'batchIncrementUsages',
        );
    });

    it('requests events and relays the audio they carry', async () => {
        speechCreateMock.mockResolvedValueOnce(
            eventResponse(
                audioEvent('AAA-') +
                    audioEvent('BBB') +
                    doneEvent({ input_tokens: 3, output_tokens: 40 }) +
                    'data: [DONE]\n\n',
            ),
        );

        const result = (await withTestActor(() =>
            makeProvider().synthesize({ text: 'hi' }),
        )) as { stream: Readable };

        expect(speechCreateMock.mock.calls[0]![0].stream_format).toBe('sse');
        expect((await readStreamResult(result)).toString()).toBe('AAA-BBB');
    });

    it('bills the input and audio tokens OpenAI reports, after holding the text and instructions', async () => {
        speechCreateMock.mockResolvedValueOnce(
            eventResponse(
                audioEvent('audio') +
                    doneEvent({ input_tokens: 14, output_tokens: 500 }),
            ),
        );
        const text = '1≤2≥3';
        const instructions = 'Speak slowly';

        await readStreamResult(
            await withTestActor(() =>
                makeProvider().synthesize({ text, instructions }),
            ),
        );

        const costs = OPENAI_TTS_TOKEN_COSTS['gpt-4o-mini-tts']!;
        expect(admitSpy.mock.calls[0]![1]).toBe(
            OPENAI_TTS_COSTS['gpt-4o-mini-tts']! *
                (text.length + instructions.length),
        );
        await vi.waitFor(() =>
            expect(batchIncrementUsagesSpy).toHaveBeenCalledTimes(1),
        );
        expect(batchIncrementUsagesSpy.mock.calls[0]![1]).toEqual([
            {
                usageType: 'openai:gpt-4o-mini-tts:input',
                usageAmount: 14,
                costOverride: 14 * costs.input,
            },
            {
                usageType: 'openai:gpt-4o-mini-tts:output:audio',
                usageAmount: 500,
                costOverride: 500 * costs.outputAudio,
            },
        ]);
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });

    it('charges the hold when the stream ends without usage', async () => {
        speechCreateMock.mockResolvedValueOnce(
            eventResponse(audioEvent('audio')),
        );
        const text = 'cut short';

        await readStreamResult(
            await withTestActor(() => makeProvider().synthesize({ text })),
        );

        await vi.waitFor(() =>
            expect(incrementUsageSpy).toHaveBeenCalledTimes(1),
        );
        const [, usageType, count, cost] = incrementUsageSpy.mock.calls[0]!;
        expect(usageType).toBe('openai:gpt-4o-mini-tts:character');
        expect(count).toBe(text.length);
        expect(cost).toBe(OPENAI_TTS_COSTS['gpt-4o-mini-tts']! * text.length);
    });

    describe('unread usage fields', () => {
        const unread = (path: string) =>
            `[ai-chat] usage field ${path} on openai:gpt-4o-mini-tts is not read by metering`;
        const READ_FIELDS = { input_tokens: 14, output_tokens: 500 };
        const synthesizeWith = async (usage: Record<string, number>) => {
            const settled = batchIncrementUsagesSpy.mock.calls.length + 1;
            speechCreateMock.mockResolvedValueOnce(
                eventResponse(audioEvent('audio') + doneEvent(usage)),
            );
            await readStreamResult(
                await withTestActor(() =>
                    makeProvider().synthesize({ text: 'hi' }),
                ),
            );
            await vi.waitFor(() =>
                expect(batchIncrementUsagesSpy).toHaveBeenCalledTimes(settled),
            );
        };

        it('stays quiet for a usage of only the fields metering reads', async () => {
            expect(
                await unreadUsageWarnings(() => synthesizeWith(READ_FIELDS)),
            ).toEqual([]);
        });

        it('names the documented fields metering does not read', async () => {
            expect(
                await unreadUsageWarnings(() =>
                    synthesizeWith({
                        input_tokens: 14,
                        output_tokens: 500,
                        total_tokens: 514,
                    }),
                ),
            ).toEqual([unread('total_tokens')]);
        });

        it('warns once about an unknown count and charges the same', async () => {
            await synthesizeWith(READ_FIELDS);
            const plain = batchIncrementUsagesSpy.mock.calls[0];
            batchIncrementUsagesSpy.mockClear();
            const probe = { ...READ_FIELDS, probe_characters: 2 };
            const warnings = await unreadUsageWarnings(async () => {
                await synthesizeWith(probe);
                await synthesizeWith(probe);
            });
            expect(warnings).toEqual([unread('probe_characters')]);
            expect(batchIncrementUsagesSpy.mock.calls).toEqual([plain, plain]);
        });
    });
});

// ── Error paths ─────────────────────────────────────────────────────

describe('OpenAITTSProvider.synthesize error paths', () => {
    it('propagates upstream OpenAI errors and does not meter when the call rejects', async () => {
        const provider = makeProvider();
        const sdkError = new Error('upstream blew up');
        speechCreateMock.mockRejectedValueOnce(sdkError);

        await expect(
            withTestActor(() => provider.synthesize({ text: 'hi' })),
        ).rejects.toBe(sdkError);
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });
});
