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

import { describe, expect, it } from 'vitest';
import {
    estimateOutputTokens,
    estimatePrompt,
    estimatePromptTokens,
    estimateTextTokens,
    UNMEASURED_ATTACHMENT_TOKENS,
} from './usageEstimate.js';
import { buildPdf } from '../../../../../testFixtures/pdf.js';

// A ~150KB base64 payload — the shape a client sends video frames in.
const base64Image = (bytes: number) =>
    `data:image/jpeg;base64,${'A'.repeat(Math.ceil(bytes / (3 / 4)))}`;

describe('estimateTextTokens', () => {
    it('is zero for empty text', () => {
        expect(estimateTextTokens('')).toBe(0);
    });

    it('scales with length', () => {
        const short = estimateTextTokens('hello world');
        const long = estimateTextTokens('hello world '.repeat(100));
        expect(long).toBeGreaterThan(short);
    });

    it('counts words the way splitting on \\s+ does', () => {
        const splitEstimate = (text: string) =>
            Math.floor(
                (text.length / 4 + text.split(/\s+/).length * (4 / 3)) / 2,
            );
        for (const text of [
            'a',
            ' a',
            'a ',
            '  a  b\t\nc  ',
            'x y z w     　﻿v',
            'é ü 日本語 テキスト',
            '\r\n\v\f',
        ]) {
            expect(estimateTextTokens(text), JSON.stringify(text)).toBe(
                splitEstimate(text),
            );
        }
    });

    it('gives text past the scan budget the word density scanned so far', () => {
        const text = 'ab cd '.repeat(1000);
        const budget = { chars: 12, scannedChars: 0, scannedRuns: 0 };
        // Uniform text extrapolates to the full count.
        expect(estimateTextTokens(text, budget)).toBe(estimateTextTokens(text));
        expect(budget.chars).toBe(0);
        // A later part with no budget left takes the same density.
        expect(estimateTextTokens(text, budget)).toBe(estimateTextTokens(text));
    });
});

describe('estimatePromptTokens', () => {
    it('scans a bounded amount of text per prompt', () => {
        // Many parts, each under the budget alone, past it together; the
        // unscanned ones are extrapolated, which is exact for uniform text.
        const part = 'lorem ipsum dolor '.repeat(30_000);
        const parts = Array.from({ length: 8 }, () => ({ text: part }));
        expect(estimatePromptTokens([{ role: 'user', content: parts }])).toBe(
            8 * estimateTextTokens(part),
        );
    });

    it('counts plain string content', () => {
        const tokens = estimatePromptTokens([
            { role: 'user', content: 'a fairly ordinary sentence to price' },
        ]);
        expect(tokens).toBeGreaterThan(0);
    });

    it('counts normalized text parts', () => {
        const tokens = estimatePromptTokens([
            {
                role: 'user',
                content: [{ type: 'text', text: 'describe this frame' }],
            },
        ]);
        expect(tokens).toBeGreaterThan(0);
    });

    // The leak this estimator exists for: a prompt made almost entirely of
    // image data used to price as an empty one, so an account with nothing
    // left could still send it.
    it('prices an inline image on its payload size, not as free', () => {
        const tokens = estimatePromptTokens([
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'what is happening here?' },
                    {
                        type: 'image_url',
                        image_url: { url: base64Image(150_000) },
                    },
                ],
            },
        ]);
        expect(tokens).toBeGreaterThan(900);
    });

    it('scales with the number of frames attached', () => {
        const frame = {
            type: 'image_url',
            image_url: { url: base64Image(150_000) },
        };
        const one = estimatePromptTokens([
            { role: 'user', content: [frame] },
        ]);
        const ten = estimatePromptTokens([
            { role: 'user', content: Array.from({ length: 10 }, () => frame) },
        ]);
        expect(ten).toBeGreaterThan(one * 9);
    });

    it('prices Anthropic-style base64 sources', () => {
        const tokens = estimatePromptTokens([
            {
                role: 'user',
                content: [
                    {
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: 'image/png',
                            data: 'A'.repeat(200_000),
                        },
                    },
                ],
            },
        ]);
        expect(tokens).toBeGreaterThan(900);
    });

    it('charges a flat estimate for attachments it cannot measure', () => {
        const remote = estimatePromptTokens([
            {
                role: 'user',
                content: [
                    {
                        type: 'image_url',
                        image_url: { url: 'https://example.com/cat.png' },
                    },
                ],
            },
        ]);
        const fsRef = estimatePromptTokens([
            {
                role: 'user',
                content: [{ puter_path: '/user/Desktop/scan.pdf' }],
            },
        ]);
        expect(remote).toBeGreaterThan(0);
        expect(fsRef).toBeGreaterThan(0);
    });

    it('counts tool traffic as the text it serializes to', () => {
        const tokens = estimatePromptTokens([
            {
                role: 'assistant',
                content: [
                    {
                        type: 'tool_use',
                        id: 't1',
                        name: 'search',
                        input: { query: 'a'.repeat(4000) },
                    },
                ],
            },
        ]);
        expect(tokens).toBeGreaterThan(100);
    });

    describe('tool results', () => {
        const base64 = 'A'.repeat(2_000_000);
        const image = {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: base64 },
        };
        const toolResult = (content: unknown) => [
            {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 't1', content }],
            },
        ];
        const topLevel = (part: unknown) =>
            estimatePromptTokens([{ role: 'user', content: [part] }]);

        it('prices an image inside a tool result like a top-level image, not as its base64 text', () => {
            const nested = estimatePromptTokens(toolResult([image]));
            expect(nested).toBe(topLevel(image));
            // 1.5 MB of image at 150 bytes a token.
            expect(nested).toBe(10_000);
        });

        it('keeps nine screenshots in a tool result near what the images cost', () => {
            const tokens = estimatePromptTokens(
                toolResult(Array.from({ length: 9 }, () => image)),
            );
            expect(tokens).toBe(90_000);
        });

        it('prices an OpenAI-style image part inside a tool result as an attachment', () => {
            const part = {
                type: 'image_url',
                image_url: { url: `data:image/png;base64,${base64}` },
            };
            expect(estimatePromptTokens(toolResult([part]))).toBe(topLevel(part));
        });

        it('adds the text blocks around an image to its estimate', () => {
            const text = { type: 'text', text: 'word '.repeat(2000) };
            const textOnly = estimatePromptTokens(toolResult([text]));
            expect(textOnly).toBeGreaterThan(1000);
            expect(estimatePromptTokens(toolResult([text, image]))).toBe(
                textOnly + 10_000,
            );
        });

        it('still counts text, strings and other blocks as the text they serialize to', () => {
            const sentence = 'tool output '.repeat(500);
            const asString = estimatePromptTokens(toolResult(sentence));
            expect(asString).toBeGreaterThan(500);
            expect(estimatePromptTokens(toolResult([sentence]))).toBe(asString);
            expect(
                estimatePromptTokens(
                    toolResult([{ type: 'search_result', title: sentence }]),
                ),
            ).toBeGreaterThanOrEqual(asString);
            expect(estimatePromptTokens(toolResult(undefined))).toBe(0);
        });
    });

    // Model-output shapes come back around as history in multi-turn
    // conversations. They are text; falling through to the attachment
    // default would price a few sentences of reasoning like a full frame
    // and 402 accounts that could easily afford their prompt.
    it('prices replayed thinking/reasoning/refusal blocks as their text', () => {
        const sentence = 'a short run of replayed reasoning text';
        const asText = estimatePromptTokens([
            { role: 'assistant', content: [{ type: 'text', text: sentence }] },
        ]);
        for (const part of [
            { type: 'thinking', thinking: sentence },
            { type: 'reasoning', reasoning: sentence },
            { type: 'refusal', refusal: sentence },
        ]) {
            expect(
                estimatePromptTokens([{ role: 'assistant', content: [part] }]),
            ).toBe(asText);
        }
    });

    it('counts a replayed fallback marker as no tokens', () => {
        expect(
            estimatePromptTokens([
                {
                    role: 'assistant',
                    content: [
                        {
                            type: 'fallback',
                            from: { model: 'claude-opus-5-5' },
                            to: { model: 'claude-opus-4-8' },
                        },
                    ],
                },
            ]),
        ).toBe(0);
    });

    it('is zero for nothing at all', () => {
        expect(estimatePromptTokens([])).toBe(0);
        expect(estimatePromptTokens(undefined)).toBe(0);
    });
});

describe('estimatePromptTokens compaction blocks', () => {
    const withCompaction = (encrypted_content: unknown) => [
        { role: 'assistant', content: [{ type: 'compaction', encrypted_content }] },
    ];

    it('counts the encrypted content as text', () => {
        expect(estimatePromptTokens(withCompaction('a'.repeat(400)))).toBe(
            estimateTextTokens('a'.repeat(400)),
        );
    });

    it('counts content that is not a string by its JSON', () => {
        expect(
            estimatePromptTokens(withCompaction({ toString: null, blob: 'abcdefgh' })),
        ).toBe(estimateTextTokens('{"toString":null,"blob":"abcdefgh"}'));
    });
});

describe('estimatePromptTokens documents', () => {
    const prose = 'The quick brown fox jumps over the lazy dog. '.repeat(2000);
    const withDocument = (document: Record<string, unknown>) => [
        { role: 'user', content: [{ type: 'document', ...document }] },
    ];
    const pdf = (pages: number) => buildPdf(pages).toString('base64');

    it('counts a text source as the text it holds', () => {
        expect(
            estimatePromptTokens(
                withDocument({
                    source: {
                        type: 'text',
                        media_type: 'text/plain',
                        data: prose,
                    },
                }),
            ),
        ).toBe(estimateTextTokens(prose));
    });

    it('counts a content source by its parts', () => {
        expect(
            estimatePromptTokens(
                withDocument({
                    source: {
                        type: 'content',
                        content: [
                            { type: 'text', text: prose },
                            { type: 'text', text: 'a second block' },
                        ],
                    },
                }),
            ),
        ).toBe(
            estimatePromptTokens([
                { role: 'user', content: prose },
                { role: 'user', content: 'a second block' },
            ]),
        );
        expect(
            estimatePromptTokens(
                withDocument({ source: { type: 'content', content: prose } }),
            ),
        ).toBe(estimateTextTokens(prose));
    });

    it('counts a document title and context', () => {
        const source = { type: 'text', media_type: 'text/plain', data: 'body' };
        expect(
            estimatePromptTokens(
                withDocument({ source, title: 'Report', context: prose }),
            ),
        ).toBeGreaterThan(estimateTextTokens(prose));
    });

    it('charges a PDF at least a page rate for each page it holds', async () => {
        const document = (data: string) =>
            withDocument({
                source: { type: 'base64', media_type: 'application/pdf', data },
            });
        expect((await estimatePrompt(document(pdf(40)))).tokens).toBe(
            40 * 2500,
        );
        const packed = buildPdf(12, { objectStream: true }).toString('base64');
        expect((await estimatePrompt(document(packed))).tokens).toBe(12 * 2500);
        expect(
            (
                await estimatePrompt([
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'image_url',
                                image_url: {
                                    url: `data:application/pdf;base64,${pdf(3)}`,
                                },
                            },
                        ],
                    },
                ])
            ).tokens,
        ).toBe(3 * 2500);
        expect(estimatePromptTokens(document(pdf(40)))).toBeLessThan(2500);
    });

    it('scans a bounded amount of PDF per prompt', async () => {
        // 9 MiB of padding ahead of the pages puts them past the scan.
        const padded = Buffer.concat([
            Buffer.from('%PDF-1.4\n'),
            Buffer.alloc(9 * 1024 * 1024, 0x20),
            Buffer.from('1 0 obj << /Type /Page >> endobj\n'.repeat(5000)),
        ]).toString('base64');
        const source = (data: string) => ({
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data },
        });
        const alone = [{ role: 'user', content: [source(padded)] }];
        expect((await estimatePrompt(alone)).tokens).toBe(
            estimatePromptTokens(alone),
        );
        // A second PDF in the same prompt has no budget left to be scanned.
        const both = [
            { role: 'user', content: [source(padded), source(pdf(40))] },
        ];
        expect((await estimatePrompt(both)).tokens).toBe(
            estimatePromptTokens(both),
        );
    });

    it('keeps the byte rate for a PDF whose pages it cannot find', async () => {
        const data = Buffer.concat([
            Buffer.from('%PDF-1.7\n'),
            Buffer.alloc(300_000, 0x41),
        ]).toString('base64');
        expect(
            (
                await estimatePrompt(
                    withDocument({
                        source: {
                            type: 'base64',
                            media_type: 'application/pdf',
                            data,
                        },
                    }),
                )
            ).tokens,
        ).toBe(Math.ceil(300_009 / 150));
    });

    it('charges a document it cannot read the flat estimate', () => {
        expect(
            estimatePromptTokens(
                withDocument({
                    source: { type: 'url', url: 'https://example.com/a.pdf' },
                }),
            ),
        ).toBe(UNMEASURED_ATTACHMENT_TOKENS);
        expect(
            estimatePromptTokens(
                withDocument({ source: { type: 'file', file_id: 'file_1' } }),
            ),
        ).toBe(UNMEASURED_ATTACHMENT_TOKENS);
    });
});

describe('estimatePrompt', () => {
    it('adds the tool list, as its JSON, to the message estimate', async () => {
        const messages = [{ role: 'user', content: 'hello there' }];
        const tools = [
            { name: 'lookup', input_schema: { type: 'object' } },
            { name: 'search', input_schema: { type: 'object' } },
        ];
        expect((await estimatePrompt(messages, tools)).tokens).toBe(
            estimatePromptTokens(messages) +
                estimateTextTokens(JSON.stringify(tools)),
        );
        expect((await estimatePrompt(messages, [])).tokens).toBe(
            estimatePromptTokens(messages),
        );
    });

    it('bounds text at a token a byte', async () => {
        const text = '漢字'.repeat(1000);
        const tools = [{ name: 'lookup' }];
        const { tokens, ceiling } = await estimatePrompt(
            [
                { role: 'user', content: text },
                { role: 'user', content: [{ type: 'text', text: 'plain' }] },
            ],
            tools,
        );
        expect(ceiling).toBe(
            Buffer.byteLength(text) +
                Buffer.byteLength('plain') +
                Buffer.byteLength(JSON.stringify(tools)),
        );
        expect(ceiling).toBeGreaterThan(tokens);
    });

    it('bounds an image at the most a provider bills for one', async () => {
        const image = (url: string) => [
            { role: 'user', content: [{ type: 'image_url', image_url: { url } }] },
        ];
        expect((await estimatePrompt(image(base64Image(1500)))).ceiling).toBe(5000);
        const large = await estimatePrompt(image(base64Image(3_000_000)));
        expect(large.ceiling).toBe(large.tokens);
    });

    it('adds only the flat estimate for a part no counter can read', async () => {
        const { tokens, ceiling } = await estimatePrompt([
            {
                role: 'user',
                content: [
                    {
                        type: 'image_url',
                        image_url: { url: 'https://example.com/cat.png' },
                    },
                    { puter_path: '/user/Desktop/scan.pdf' },
                    {
                        type: 'video_url',
                        video_url: { url: 'https://example.com/clip.mp4' },
                    },
                ],
            },
        ]);
        expect(tokens).toBe(3 * UNMEASURED_ATTACHMENT_TOKENS);
        expect(ceiling).toBe(tokens);
    });

    it('marks a prompt with a document given by URL', async () => {
        const url = 'https://example.com/a.pdf';
        const unread = async (part: Record<string, unknown>) =>
            (await estimatePrompt([{ role: 'user', content: [part] }]))
                .unreadDocument;
        const document = { type: 'document', source: { type: 'url', url } };

        expect(await unread(document)).toBe(true);
        expect(await unread({ type: 'tool_result', content: [document] })).toBe(
            true,
        );
        expect(await unread({ type: 'input_file', file_url: url })).toBe(true);
        expect(await unread({ type: 'file', file: { file_data: url } })).toBe(
            true,
        );

        expect(
            await unread({ type: 'image', source: { type: 'url', url } }),
        ).toBe(false);
        expect(
            await unread({ type: 'image_url', image_url: { url } }),
        ).toBe(false);
        expect(await unread({ puter_path: '/user/a.pdf' })).toBe(false);
    });

    it('counts the pages of a PDF in an OpenAI file part', async () => {
        const file_data = `data:application/pdf;base64,${buildPdf(40).toString('base64')}`;
        const { tokens, unreadDocument } = await estimatePrompt([
            { role: 'user', content: [{ type: 'file', file: { file_data } }] },
        ]);
        expect(tokens).toBe(40 * 2500);
        expect(unreadDocument).toBe(false);
    });

    it('counts the IDs, names and arguments of tool calls kept beside an assistant message’s text', async () => {
        const args = 'word '.repeat(1600);
        const toolCalls = [
            {
                id: 'call_1',
                type: 'function',
                function: { name: 'write', arguments: args },
                // Vendor metadata a provider may drop is not counted.
                extra_content: { google: { thought_signature: 'x'.repeat(16_000) } },
            },
        ];
        const text = [{ type: 'text', text: 'ok' }];
        const alone = await estimatePrompt([{ role: 'assistant', content: text }]);
        const withCalls = await estimatePrompt([
            { role: 'assistant', content: text, tool_calls: toolCalls },
        ]);
        expect(withCalls.tokens - alone.tokens).toBe(
            estimateTextTokens('call_1') +
                estimateTextTokens('write') +
                estimateTextTokens(args),
        );
        expect(withCalls.ceiling - alone.ceiling).toBe(
            Buffer.byteLength('call_1write') + Buffer.byteLength(args),
        );
    });

    it('bounds tool examples it leaves out of the estimate', async () => {
        const tool = {
            type: 'function',
            function: { name: 'lookup', parameters: { type: 'object' } },
        };
        const examples = [{ input: { query: 'word '.repeat(400) } }];
        const withExamples = await estimatePrompt(
            [],
            [{ ...tool, input_examples: examples }],
        );
        expect(withExamples.tokens).toBe(
            (await estimatePrompt([], [tool])).tokens,
        );
        expect(withExamples.ceiling).toBe(
            Buffer.byteLength(
                JSON.stringify([{ ...tool, input_examples: examples }]),
            ),
        );
    });

    it('counts an attachment that carries a caption', async () => {
        const url = base64Image(1500);
        const captioned = await estimatePrompt([
            {
                role: 'user',
                content: [
                    { type: 'image_url', image_url: { url }, text: 'a cat' },
                ],
            },
        ]);
        const apart = await estimatePrompt([
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'a cat' },
                    { type: 'image_url', image_url: { url } },
                ],
            },
        ]);
        expect(captioned).toEqual(apart);
        expect(captioned.media).toBe(true);
        const audio = await estimatePrompt([
            {
                role: 'user',
                content: [
                    {
                        type: 'input_audio',
                        input_audio: { data: 'AAAA', format: 'wav' },
                        text: 'a cat',
                    },
                ],
            },
        ]);
        expect(audio.ceiling).toBe(Number.POSITIVE_INFINITY);
        expect(audio.media).toBe(true);
    });

    it('reads a text part as its text alone', async () => {
        const ok = await estimatePrompt([
            { role: 'user', content: [{ type: 'text', text: 'ok' }] },
        ]);
        expect(
            await estimatePrompt([
                {
                    role: 'user',
                    content: [{ type: 'text', text: 'ok', data: 'AAAA' }],
                },
            ]),
        ).toEqual(ok);
    });

    it('counts a tool call block’s ID and name with its input', async () => {
        const call = async (id: string) =>
            (await estimatePrompt([
                {
                    role: 'assistant',
                    content: [
                        { type: 'tool_use', id, name: 'write', input: { a: 1 } },
                    ],
                },
            ])).ceiling;
        expect((await call('call_' + 'x'.repeat(32))) - (await call('call_'))).toBe(
            32,
        );
    });

    it('tells a prompt with media from a text-only one', async () => {
        const mediaOf = async (content: unknown) =>
            (await estimatePrompt([{ role: 'user', content }])).media;
        expect(await mediaOf('hello')).toBe(false);
        expect(
            await mediaOf([
                { type: 'text', text: 'hello' },
                { type: 'tool_result', tool_use_id: 'call_1', content: 'found' },
                {
                    type: 'tool_result',
                    tool_use_id: 'call_2',
                    content: [{ type: 'text', text: 'found' }],
                },
            ]),
        ).toBe(false);
        for (const part of [
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            {
                type: 'document',
                source: { type: 'text', media_type: 'text/plain', data: 'hi' },
            },
            {
                type: 'tool_result',
                tool_use_id: 'call_1',
                content: [{ type: 'search_result', source: 'https://example.com' }],
            },
            {
                type: 'document',
                source: {
                    type: 'base64',
                    media_type: 'application/pdf',
                    data: 'JVBERi0xLjQK',
                },
            },
            { puter_path: '/user/Desktop/notes.txt' },
            { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } },
            {
                type: 'tool_result',
                tool_use_id: 'call_1',
                content: [
                    {
                        type: 'image',
                        source: { type: 'url', url: 'https://example.com/a.png' },
                    },
                ],
            },
        ]) {
            expect(await mediaOf([part])).toBe(true);
        }
    });

    it('reads a data URI scheme in any case', async () => {
        const ceilingOf = async (url: string) =>
            (
                await estimatePrompt([
                    { role: 'user', content: [{ type: 'video_url', video_url: { url } }] },
                ])
            ).ceiling;
        expect(await ceilingOf('DATA:video/mp4;base64,AAAA')).toBe(
            Number.POSITIVE_INFINITY,
        );
        const image = await estimatePrompt([
            {
                role: 'user',
                content: [
                    {
                        type: 'image_url',
                        image_url: { url: 'DATA:image/png;base64,AAAA' },
                    },
                ],
            },
        ]);
        expect(image.tokens).toBe(1);
        expect(image.ceiling).toBe(5000);
    });

    it('has no bound for inline media that is not an image, or a part it does not know', async () => {
        const ceilingOf = async (part: Record<string, unknown>) =>
            (await estimatePrompt([{ role: 'user', content: [part] }])).ceiling;
        expect(
            await ceilingOf({
                type: 'document',
                source: {
                    type: 'base64',
                    media_type: 'application/pdf',
                    data: 'JVBERi0xLjQK',
                },
            }),
        ).toBe(Number.POSITIVE_INFINITY);
        expect(
            await ceilingOf({
                type: 'image_url',
                image_url: { url: 'data:video/mp4;base64,AAAA' },
            }),
        ).toBe(Number.POSITIVE_INFINITY);
        expect(
            await ceilingOf({
                type: 'video_url',
                video_url: { url: 'data:video/mp4;base64,AAAA' },
            }),
        ).toBe(Number.POSITIVE_INFINITY);
        expect(await ceilingOf({ type: 'web_search_tool_result', content: [] })).toBe(
            Number.POSITIVE_INFINITY,
        );
    });
});

describe('estimateOutputTokens', () => {
    it('is zero when nothing was emitted', () => {
        expect(estimateOutputTokens(0)).toBe(0);
        expect(estimateOutputTokens(Number.NaN)).toBe(0);
    });

    it('converts characters to tokens', () => {
        expect(estimateOutputTokens(400)).toBe(100);
    });
});
