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
 * Offline unit tests for SpeechToTextDriver.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock
 * redis) configured with an OpenAI API key, then drives
 * `server.drivers.aiSpeech2Txt` directly. The OpenAI SDK is mocked at
 * the module boundary — that's the real network egress point — so the
 * driver never reaches OpenAI. Audio inputs use `data:` URLs through
 * the live `loadFileInput`, and the FS-resolution branch is exercised
 * by writing a real file via `server.services.fs.write`. Aligns with
 * AGENTS.md: "Prefer test server over mocking deps."
 */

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
import { v4 as uuidv4 } from 'uuid';

import type { Actor } from '../../../../core/actor.js';
import { runWithContext } from '../../../../core/context.js';
import { PuterServer } from '../../../../server.js';
import type { MeteringService } from '../../../../services/metering/MeteringService.js';
import { setupTestServer, withAiCostFactorHook } from '../../../../testUtil.js';
import { unreadUsageWarnings } from '../../../../util/aiUnreadUsageTestUtil.js';
import { generateDefaultFsentries } from '../../../../util/userProvisioning.js';
import type { SpeechToTextDriver } from './SpeechToTextDriver.js';
import { SPEECH_TO_TEXT_COSTS } from '../../providers/openai/speechToText/costs.js';

// ── OpenAI SDK mock ─────────────────────────────────────────────────
//
// The driver does `import OpenAI, { toFile } from 'openai'` and then
// calls `audio.transcriptions.create` / `audio.translations.create`.
// Mock the constructor + `toFile` so the driver never actually issues
// a network request and we can inspect the payload it would have sent.

const {
    transcriptionsCreateMock,
    translationsCreateMock,
    openAICtor,
    toFileMock,
} = vi.hoisted(() => ({
    transcriptionsCreateMock: vi.fn(),
    translationsCreateMock: vi.fn(),
    openAICtor: vi.fn(),
    // Capture the (buffer, filename, options) handed to `toFile` and
    // return a sentinel object so we can assert it was forwarded as
    // `payload.file` to the OpenAI call. Real toFile builds a multipart
    // FileLike which would otherwise leak into the assertions.
    toFileMock: vi.fn(
        async (
            buffer: unknown,
            filename: string,
            options?: { type?: string },
        ) => ({
            __mockFile: true,
            buffer,
            filename,
            type: options?.type,
        }),
    ),
}));

vi.mock('openai', () => {
    const OpenAICtor = vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
        opts: unknown,
    ) {
        openAICtor(opts);
        this.audio = {
            transcriptions: { create: transcriptionsCreateMock },
            translations: { create: translationsCreateMock },
            // Sibling TTS provider in the same PuterServer constructs
            // its own OpenAI client during boot — keep that namespace
            // populated so the boot doesn't crash on missing fields.
            speech: { create: vi.fn() },
        };
        this.chat = { completions: { create: vi.fn() } };
        this.images = { generate: vi.fn() };
        this.responses = { create: vi.fn() };
    });
    // Two consumer shapes coexist in the codebase:
    //   - `import OpenAI from 'openai'; new OpenAI(...)`            (this driver)
    //   - `import openai from 'openai'; new openai.OpenAI(...)`     (Ollama chat)
    // The default export has to satisfy both, so attach `.OpenAI` onto
    // the constructor itself before returning.
    (OpenAICtor as unknown as { OpenAI: unknown }).OpenAI = OpenAICtor;
    return {
        OpenAI: OpenAICtor,
        default: OpenAICtor,
        toFile: toFileMock,
    };
});

// ── Test harness ────────────────────────────────────────────────────

let server: PuterServer;
let driver: SpeechToTextDriver;
let admitSpy: MockInstance<MeteringService['reserveCreditsIfAffordable']>;
let incrementUsageSpy: MockInstance<MeteringService['incrementUsage']>;

beforeAll(async () => {
    server = await setupTestServer({
        providers: {
            'openai-speech-to-text': { apiKey: 'openai-test-key' },
        },
    } as never);
    driver = server.drivers.aiSpeech2Txt as unknown as SpeechToTextDriver;
});

afterAll(async () => {
    await server?.shutdown();
});

beforeEach(() => {
    transcriptionsCreateMock.mockReset();
    translationsCreateMock.mockReset();
    openAICtor.mockReset();
    toFileMock.mockClear();
    // Spy on metering — keep the real impl so its recording side runs,
    // but capture calls so per-test assertions can inspect them.
    admitSpy = vi.spyOn(server.services.metering, 'reserveCreditsIfAffordable');
    incrementUsageSpy = vi.spyOn(server.services.metering, 'incrementUsage');
});

afterEach(() => {
    vi.restoreAllMocks();
});

const makeUser = async (): Promise<{ actor: Actor; userId: number }> => {
    const username = `stt-${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: 100 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    await generateDefaultFsentries(
        server.clients.db,
        server.stores.user,
        created,
    );
    const refreshed = (await server.stores.user.getById(created.id))!;
    return {
        userId: refreshed.id,
        actor: {
            user: {
                id: refreshed.id,
                uuid: refreshed.uuid,
                username: refreshed.username,
                email: refreshed.email ?? null,
                email_confirmed: true,
            } as Actor['user'],
        },
    };
};

const withActor = <T>(actor: Actor, fn: () => T | Promise<T>): Promise<T> =>
    Promise.resolve(runWithContext({ actor }, fn));

const dataUrl = (buffer: Buffer, mime: string) =>
    `data:${mime};base64,${buffer.toString('base64')}`;

// ── getReportedCosts ────────────────────────────────────────────────

describe('SpeechToTextDriver.getReportedCosts', () => {
    it('mirrors every entry in costs.ts as a per-second line item', () => {
        const reported = driver.getReportedCosts();

        // The driver aggregates the xAI line item and Gemini's two token
        // rates alongside OpenAI's catalogue.
        expect(reported).toHaveLength(
            Object.keys(SPEECH_TO_TEXT_COSTS).length + 3,
        );
        for (const [usageType, ucentsPerUnit] of Object.entries(
            SPEECH_TO_TEXT_COSTS,
        )) {
            expect(reported).toContainEqual({
                usageType,
                ucentsPerUnit,
                unit: 'second',
                source: 'driver:aiSpeech2Txt',
            });
        }
    });
});

// ── list_models ─────────────────────────────────────────────────────

describe('SpeechToTextDriver.list_models', () => {
    it('returns the full catalog with response_formats and capability flags', async () => {
        const models = await driver.list_models();
        const ids = models.map((m) => m.id);

        expect(ids).toContain('gpt-transcribe');
        // Deprecated by OpenAI; must not be advertised.
        for (const id of [
            'gpt-4o-mini-transcribe',
            'gpt-4o-transcribe',
            'gpt-4o-transcribe-diarize',
            'whisper-1',
        ]) {
            expect(ids).not.toContain(id);
        }

        const transcribe = models.find((m) => m.id === 'gpt-transcribe')!;
        expect(transcribe.type).toBe('transcription');
        expect(transcribe.supports_prompt).toBe(true);
        expect(transcribe.supports_logprobs).toBe(true);
        expect(transcribe.response_formats).toEqual(['json', 'text']);
    });
});

// ── test_mode bypass ────────────────────────────────────────────────

describe('SpeechToTextDriver.transcribe test_mode', () => {
    it('returns the canned sample for transcribe, bypassing all I/O', async () => {
        const result = (await driver.transcribe({
            file: undefined,
            test_mode: true,
        })) as { text: string; model: string; language: string };

        expect(result.text).toMatch(/sample transcription/i);
        expect(result.language).toBe('en');
        // No file required, no actor required, no SDK / metering hit.
        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
        expect(translationsCreateMock).not.toHaveBeenCalled();
        expect(incrementUsageSpy).not.toHaveBeenCalled();
        expect(result.model).toBe('gpt-transcribe');
    });

    it('echoes an explicit model in test_mode rather than the default', async () => {
        const result = (await driver.transcribe({
            file: undefined,
            test_mode: true,
            model: 'custom-model',
        })) as { model: string };
        expect(result.model).toBe('custom-model');
    });
});

// ── Argument validation ─────────────────────────────────────────────

describe('SpeechToTextDriver argument validation', () => {
    it.each(['transcribe', 'translate'] as const)(
        'answers 400 from %s for an option value that cannot be text',
        async (method) => {
            await expect(
                driver[method]({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                    language: { toString: null },
                } as never),
            ).rejects.toMatchObject({
                statusCode: 400,
                legacyCode: 'bad_request',
                message: '`language` is not a usable value',
            });
            expect(transcriptionsCreateMock).not.toHaveBeenCalled();
        },
    );

    it('rejects streaming with 400 — not yet supported', async () => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                    stream: true,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    });

    it('throws 400 when file is missing', async () => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () => driver.transcribe({ file: undefined })),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('throws 401 when no actor is on the request context', async () => {
        await expect(
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
            }),
        ).rejects.toMatchObject({ statusCode: 401 });
    });

    it('throws 400 on an unknown model', async () => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                    model: 'totally-not-real',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    });

    it('checks the model before reading the audio', async () => {
        const { actor, userId } = await makeUser();
        const username = (await server.stores.user.getById(userId))!.username;
        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: `/${username}/missing.mp3`,
                    model: 'totally-not-real',
                }),
            ),
        ).rejects.toMatchObject({
            statusCode: 400,
            message: 'Unsupported model: totally-not-real',
        });
    });

    it('throws 400 when response_format is not supported by the chosen model', async () => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                    model: 'gpt-transcribe',
                    response_format: 'srt',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('throws 400 when prompt is a list instead of text', async () => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                    prompt: [null, 'names'],
                } as never),
            ),
        ).rejects.toMatchObject({
            statusCode: 400,
            message: 'prompt must be a string',
        });
        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    });

    it('rejects diarized_json, which gpt-transcribe does not produce', async () => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                    response_format: 'diarized_json',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    });

    it.each([
        'gpt-4o-mini-transcribe',
        'gpt-4o-transcribe',
        'gpt-4o-transcribe-diarize',
        'whisper-1',
    ])('rejects the deprecated %s model', async (model) => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                    model,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    });
});

// ── Credit gate ─────────────────────────────────────────────────────

describe('SpeechToTextDriver credit gate', () => {
    it('throws 402 BEFORE hitting OpenAI when actor lacks credits', async () => {
        admitSpy.mockResolvedValueOnce(null);
        const { actor } = await makeUser();

        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('audio-bytes'), 'audio/mp3'),
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 402 });

        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });
});

// ── Audio input handling ────────────────────────────────────────────

describe('SpeechToTextDriver audio input handling', () => {
    it('decodes a base64 data URL and forwards the raw buffer to OpenAI', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({
            text: 'hello world',
        });

        const audioBytes = Buffer.from('fake-mp3-bytes');
        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(audioBytes, 'audio/mp3'),
            }),
        );

        // toFile got the decoded buffer + mime type from the data URL.
        expect(toFileMock).toHaveBeenCalledTimes(1);
        const [toFileBuf, , toFileOpts] = toFileMock.mock.calls[0]!;
        expect(Buffer.isBuffer(toFileBuf)).toBe(true);
        expect((toFileBuf as Buffer).equals(audioBytes)).toBe(true);
        expect(toFileOpts).toEqual({ type: 'audio/mp3' });

        // That sentinel is what got forwarded as `payload.file`.
        const sent = transcriptionsCreateMock.mock.calls[0]![0];
        expect(sent.file).toEqual({
            __mockFile: true,
            buffer: audioBytes,
            filename: expect.any(String),
            type: 'audio/mp3',
        });
    });

    it('resolves an FS path through the live FSService and preserves the filename', async () => {
        const { actor, userId } = await makeUser();
        const audioBytes = Buffer.from('fs-backed-audio-data');
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: `/${actor.user.username}/clip.mp3`,
                size: audioBytes.byteLength,
                contentType: 'audio/mpeg',
            },
            fileContent: audioBytes,
        });

        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'ok' });

        await withActor(actor, () =>
            driver.transcribe({
                file: { path: `/${actor.user.username}/clip.mp3` },
            }),
        );

        const [, toFileName, toFileOpts] = toFileMock.mock.calls[0]!;
        expect(toFileName).toBe('clip.mp3');
        expect(toFileOpts).toEqual({ type: 'audio/mpeg' });
    });

    it('rejects audio above the 25 MB cap via loadFileInput (413 storage_limit_reached)', async () => {
        const { actor } = await makeUser();
        // 25 MiB + 1 byte → exceeds MAX_AUDIO_FILE_SIZE; loadFileInput throws
        // 413 from assertMax (not 400 — this is a payload-size error, not a
        // bad request).
        const huge = Buffer.alloc(25 * 1024 * 1024 + 1, 0);
        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(huge, 'audio/mp3'),
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 413 });
        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    });
});

// ── Model selection / payload shape ─────────────────────────────────

describe('SpeechToTextDriver model selection and payload shape', () => {
    it('defaults transcribe() to gpt-transcribe', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x' });

        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
            }),
        );

        const sent = transcriptionsCreateMock.mock.calls[0]![0];
        expect(sent.model).toBe('gpt-transcribe');
        // translate endpoint must not be touched.
        expect(translationsCreateMock).not.toHaveBeenCalled();
    });

    it('rejects translate() with 400, since no current OpenAI model translates', async () => {
        const { actor } = await makeUser();

        await expect(
            withActor(actor, () =>
                driver.translate({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(translationsCreateMock).not.toHaveBeenCalled();
        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });

    it('forwards optional fields (language, prompt, temperature) and requests logprobs via include', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x' });

        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                model: 'gpt-transcribe',
                language: 'en',
                prompt: 'transcribe this carefully',
                logprobs: true,
                temperature: 0.2,
            }),
        );

        const sent = transcriptionsCreateMock.mock.calls[0]![0];
        expect(sent.language).toBe('en');
        expect(sent.prompt).toBe('transcribe this carefully');
        expect(sent.include).toEqual(['logprobs']);
        expect(sent.logprobs).toBeUndefined();
        expect(sent.temperature).toBe(0.2);
    });

    it('keeps extra_body from overriding the response shape billing reads', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x' });

        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                model: 'gpt-transcribe',
                extra_body: {
                    response_format: 'text',
                    stream: true,
                    chunking_strategy: 'auto',
                },
            }),
        );

        const sent = transcriptionsCreateMock.mock.calls[0]![0];
        expect(sent.extra_body).toEqual({ chunking_strategy: 'auto' });
    });

    it('does not forward timestamp_granularities, which gpt-transcribe ignores', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x' });

        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                timestamp_granularities: ['word'],
            }),
        );

        const sent = transcriptionsCreateMock.mock.calls[0]![0];
        expect(sent.timestamp_granularities).toBeUndefined();
    });

    it('accepts but does not forward chunking or known-speaker options', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x' });

        const result = await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                chunking_strategy: 'auto',
                known_speaker_names: ['agent'],
            }),
        );

        expect(result).toEqual({ text: 'x' });
        const sent = transcriptionsCreateMock.mock.calls[0]![0];
        expect(sent.chunking_strategy).toBeUndefined();
        expect(sent.known_speaker_names).toBeUndefined();
    });

    it('passes extra_body through verbatim', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x' });

        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                model: 'gpt-transcribe',
                extra_body: { custom: 'value' },
            }),
        );

        const sent = transcriptionsCreateMock.mock.calls[0]![0];
        expect(sent.extra_body).toEqual({ custom: 'value' });
    });
});

// ── Response shape ──────────────────────────────────────────────────

describe('SpeechToTextDriver response shape', () => {
    it('returns a raw string when response_format=text and OpenAI yields a string', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce(
            'just the plain text transcript',
        );

        const result = await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                model: 'gpt-transcribe',
                response_format: 'text',
            }),
        );

        expect(result).toBe('just the plain text transcript');
    });

    it('extracts .text when response_format=text but OpenAI returns an object', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({
            text: 'extracted from object',
        });

        const result = await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                model: 'gpt-transcribe',
                response_format: 'text',
            }),
        );

        expect(result).toBe('extracted from object');
    });

    it('forwards the OpenAI object verbatim for non-text response formats', async () => {
        const { actor } = await makeUser();
        const upstream = {
            text: 'hello world',
            language: 'en',
            duration: 1.5,
            segments: [{ id: 0, text: 'hello' }],
        };
        transcriptionsCreateMock.mockResolvedValueOnce(upstream);

        const result = await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                model: 'gpt-transcribe',
            }),
        );

        expect(result).toBe(upstream);
    });
});

// ── Metering ────────────────────────────────────────────────────────

describe('SpeechToTextDriver metering', () => {
    it('meters estimated seconds × per-model ucents from costs.ts', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x' });

        // estimatedSeconds = max(1, ceil(bytes / 16000)). 32000 bytes → 2s.
        const audio = Buffer.alloc(32000, 0);
        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(audio, 'audio/mp3'),
                model: 'gpt-transcribe',
            }),
        );

        const usageType = 'openai:gpt-transcribe:second';
        const perSecond = SPEECH_TO_TEXT_COSTS[usageType];
        const sttCalls = incrementUsageSpy.mock.calls.filter(
            ([, type]) => type === usageType,
        );
        expect(sttCalls).toHaveLength(1);
        const [actorArg, , count, cost] = sttCalls[0]!;
        expect((actorArg as Actor).user.id).toBe(actor.user.id);
        expect(count).toBe(2);
        expect(cost).toBe(perSecond * 2);
    });

    it('clamps the metered duration to a minimum of one second', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x' });

        // 1-byte buffer → ceil(1/16000) = 1 → metered as 1 second.
        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                model: 'gpt-transcribe',
            }),
        );

        const usageType = 'openai:gpt-transcribe:second';
        const sttCalls = incrementUsageSpy.mock.calls.filter(
            ([, type]) => type === usageType,
        );
        expect(sttCalls).toHaveLength(1);
        const [, , count, cost] = sttCalls[0]!;
        expect(count).toBe(1);
        expect(cost).toBe(SPEECH_TO_TEXT_COSTS[usageType]);
    });

    it('reserves the same total it later meters', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x' });

        const audio = Buffer.alloc(32000, 0);
        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(audio, 'audio/mp3'),
                model: 'gpt-transcribe',
            }),
        );

        const usageType = 'openai:gpt-transcribe:second';
        const expected = SPEECH_TO_TEXT_COSTS[usageType] * 2;
        const creditCall = admitSpy.mock.calls[0]!;
        expect(creditCall[1]).toBe(expected);
    });

    it('meters the duration OpenAI reports, not the byte estimate', async () => {
        const { actor } = await makeUser();
        const usageType = 'openai:gpt-transcribe:second';
        const billed = async (bytes: number, seconds: number) => {
            incrementUsageSpy.mockClear();
            transcriptionsCreateMock.mockResolvedValueOnce({
                text: 'x',
                usage: { type: 'duration', seconds },
            });
            await withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.alloc(bytes, 1), 'audio/ogg'),
                }),
            );
            const [, , count, cost] = incrementUsageSpy.mock.calls.find(
                ([, type]) => type === usageType,
            )!;
            expect(cost).toBe(SPEECH_TO_TEXT_COSTS[usageType]! * count);
            return count;
        };
        // 600 s of Opus at 8 kbps, and 60 s of 44.1 kHz stereo WAV.
        expect(await billed(441_078, 600)).toBe(600);
        expect(await billed(10_584_078, 59.2)).toBe(60);
    });

    it('asks for json behind response_format=text so usage comes back', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({
            text: 'plain transcript',
            usage: { type: 'duration', seconds: 42 },
        });
        const result = await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.alloc(8000, 0), 'audio/mp3'),
                response_format: 'text',
            }),
        );
        expect(result).toBe('plain transcript');
        expect(transcriptionsCreateMock.mock.calls[0]![0].response_format).toBe(
            'json',
        );
        const usageType = 'openai:gpt-transcribe:second';
        const [, , count] = incrementUsageSpy.mock.calls.find(
            ([, type]) => type === usageType,
        )!;
        expect(count).toBe(42);
    });

    it('falls back to the byte estimate when OpenAI reports token usage', async () => {
        const { actor } = await makeUser();
        transcriptionsCreateMock.mockResolvedValueOnce({
            text: 'x',
            usage: { type: 'tokens', input_tokens: 10, output_tokens: 2 },
        });
        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.alloc(32000, 0), 'audio/mp3'),
            }),
        );
        const usageType = 'openai:gpt-transcribe:second';
        const [, , count] = incrementUsageSpy.mock.calls.find(
            ([, type]) => type === usageType,
        )!;
        expect(count).toBe(2);
    });

    it('holds and meters at the AI cost factor', async () => {
        const { actor } = await makeUser();
        const usageType = 'openai:gpt-transcribe:second';
        const metered = () =>
            incrementUsageSpy.mock.calls
                .filter(([, type]) => type === usageType)
                .map(([, , , cost]) => cost);
        const transcribe = async (charges: number) => {
            transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x' });
            await withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.alloc(32000, 0), 'audio/mp3'),
                    model: 'gpt-transcribe',
                }),
            );
            await vi.waitFor(() => expect(metered()).toHaveLength(charges));
        };
        await transcribe(1);
        await withAiCostFactorHook(server.clients.event, 2, () =>
            transcribe(2),
        );

        const [base, factored] = metered();
        expect(factored).toBe(base! * 2);
        const held = admitSpy.mock.calls.map(([, amount]) => amount);
        expect(held).toEqual([base, base! * 2]);
    });
});

// ── Error paths ─────────────────────────────────────────────────────

describe('SpeechToTextDriver error paths', () => {
    it('propagates upstream OpenAI errors and does NOT meter when the call rejects', async () => {
        const { actor } = await makeUser();
        const sdkError = new Error('upstream blew up');
        transcriptionsCreateMock.mockRejectedValueOnce(sdkError);

        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                }),
            ),
        ).rejects.toBe(sdkError);
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });
});

// ── Provider routing ────────────────────────────────────────────────

describe('SpeechToTextDriver provider routing', () => {
    it.each(['xai', 'grok', 'x-ai'])(
        'routes provider %s away from openai',
        async (provider) => {
            const { actor } = await makeUser();

            // This server carries no xAI key, so the provider's own
            // "not configured" rejection is the proof the call was routed
            // there rather than to OpenAI.
            await expect(
                withActor(actor, () =>
                    driver.transcribe({
                        file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                        provider,
                    }),
                ),
            ).rejects.toMatchObject({
                statusCode: 500,
                message: 'xAI API key not configured',
            });
            expect(transcriptionsCreateMock).not.toHaveBeenCalled();
        },
    );

    it.each(['openai', 'whisper'])(
        'routes provider %s to the OpenAI backend',
        async (provider) => {
            const { actor } = await makeUser();
            transcriptionsCreateMock.mockResolvedValueOnce({ text: 'hi' });

            await withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                    provider,
                }),
            );

            expect(transcriptionsCreateMock).toHaveBeenCalledTimes(1);
            // `provider` is the driver's business, never forwarded upstream.
            expect(
                transcriptionsCreateMock.mock.calls[0]![0],
            ).not.toHaveProperty('provider');
        },
    );

    it('throws 400 when the named provider is unknown', async () => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('a'), 'audio/mp3'),
                    provider: 'totally-not-real',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    });
});

describe('SpeechToTextDriver request log', () => {
    it('logs a transcription with its audio summarized', async () => {
        const { actor } = await makeUser();
        const emit = vi.spyOn(server.clients.event, 'emit');
        const file = dataUrl(Buffer.from('audio'), 'audio/mpeg');

        await withActor(actor, () =>
            driver.transcribe({
                file,
                model: 'gpt-transcribe',
                test_mode: true,
            }),
        );

        expect(emit).toHaveBeenCalledWith(
            'ai.log.media',
            expect.objectContaining({
                kind: 'stt',
                actor,
                model_used: 'gpt-transcribe',
                service_used: 'openai',
                parameters: expect.objectContaining({
                    file: `[data URI audio/mpeg, ${file.length} chars]`,
                }),
            }),
            {},
        );
    });

    it.each([
        ['a retired model', { model: 'whisper-1' }, 400],
        ['a translation', { translate: true }, 400],
    ])(
        'logs nothing for %s the provider refuses',
        async (_case, { model, translate }, statusCode) => {
            const { actor } = await makeUser();
            const emit = vi.spyOn(server.clients.event, 'emit');
            const args = {
                file: dataUrl(Buffer.from('audio'), 'audio/mpeg'),
                ...(model ? { model } : {}),
            };

            await expect(
                withActor(actor, () =>
                    translate
                        ? driver.translate(args)
                        : driver.transcribe(args),
                ),
            ).rejects.toMatchObject({ statusCode });

            expect(emit).not.toHaveBeenCalledWith(
                'ai.log.media',
                expect.anything(),
                expect.anything(),
            );
        },
    );

    it('logs nothing for a transcription the credit gate refuses', async () => {
        const { actor } = await makeUser();
        const emit = vi.spyOn(server.clients.event, 'emit');
        admitSpy.mockResolvedValueOnce(null);

        await expect(
            withActor(actor, () =>
                driver.transcribe({
                    file: dataUrl(Buffer.from('audio'), 'audio/mpeg'),
                    model: 'gpt-transcribe',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 402 });

        expect(transcriptionsCreateMock).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalledWith(
            'ai.log.media',
            expect.anything(),
            expect.anything(),
        );
    });

    it('logs nothing without an actor', async () => {
        const emit = vi.spyOn(server.clients.event, 'emit');

        await driver.transcribe({ file: undefined, test_mode: true });

        expect(emit).not.toHaveBeenCalledWith(
            'ai.log.media',
            expect.anything(),
            expect.anything(),
        );
    });
});

describe('SpeechToTextDriver OpenAI unread usage fields', () => {
    const unread = (path: string) =>
        `[ai-chat] usage field ${path} on openai:gpt-transcribe is not read by metering`;
    const READ_FIELDS = { type: 'duration', seconds: 42 };
    const transcribeWith = async (
        actor: Actor,
        usage: Record<string, unknown>,
    ) => {
        transcriptionsCreateMock.mockResolvedValueOnce({ text: 'x', usage });
        await withActor(actor, () =>
            driver.transcribe({
                file: dataUrl(Buffer.alloc(32000, 0), 'audio/mp3'),
            }),
        );
    };
    const secondCharges = () =>
        incrementUsageSpy.mock.calls.filter(
            ([, type]) => type === 'openai:gpt-transcribe:second',
        );

    it('stays quiet for a usage of only the fields metering reads', async () => {
        const { actor } = await makeUser();
        expect(
            await unreadUsageWarnings(() => transcribeWith(actor, READ_FIELDS)),
        ).toEqual([]);
    });

    it('names the documented fields metering does not read', async () => {
        const { actor } = await makeUser();
        const documentedTokens = {
            type: 'tokens',
            input_tokens: 14,
            input_token_details: { text_tokens: 4, audio_tokens: 10 },
            output_tokens: 45,
            total_tokens: 59,
        };
        expect(
            await unreadUsageWarnings(async () => {
                await transcribeWith(actor, READ_FIELDS);
                await transcribeWith(actor, documentedTokens);
            }),
        ).toEqual([
            unread('input_tokens'),
            unread('input_token_details.text_tokens'),
            unread('input_token_details.audio_tokens'),
            unread('output_tokens'),
            unread('total_tokens'),
        ]);
    });

    it('warns once about an unknown count and charges the same', async () => {
        const { actor } = await makeUser();
        await transcribeWith(actor, READ_FIELDS);
        const [plain] = secondCharges();
        incrementUsageSpy.mockClear();
        const probe = { ...READ_FIELDS, probe_minutes: 1 };
        const warnings = await unreadUsageWarnings(async () => {
            await transcribeWith(actor, probe);
            await transcribeWith(actor, probe);
        });
        expect(warnings).toEqual([unread('probe_minutes')]);
        expect(secondCharges()).toEqual([plain, plain]);
    });
});
