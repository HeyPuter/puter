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
 * Offline unit tests for OCRDriver.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock
 * redis) configured with both AWS Textract and Mistral OCR providers,
 * then drives `server.drivers.aiOcr` directly. The Textract and
 * Mistral SDKs are mocked at the module boundary — that's the real
 * network egress point — so the driver never reaches AWS / Mistral.
 * Inputs use `data:` URLs through the live `loadFileInput`, except
 * the S3Object-source test which writes a real FS-backed file via
 * `server.services.fs.write` so the driver picks up an `fsEntry` with
 * a bucket. Aligns with AGENTS.md: "Prefer test server over mocking
 * deps."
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
import { CreateBucketCommand } from '@aws-sdk/client-s3';
import {
    InvalidS3ObjectException,
    UnsupportedDocumentException,
} from '@aws-sdk/client-textract';
import { v4 as uuidv4 } from 'uuid';

import { SDKValidationError } from '@mistralai/mistralai/models/errors/sdkvalidationerror.js';
import type { Actor } from '../../../../core/actor.js';
import { runWithContext } from '../../../../core/context.js';
import { PuterServer } from '../../../../server.js';
import type { MeteringService } from '../../../../services/metering/MeteringService.js';
import { buildPdf } from '../../../../testFixtures/pdf.js';
import { setupTestServer } from '../../../../testUtil.js';
import { unreadUsageWarnings } from '../../../../util/aiUnreadUsageTestUtil.js';
import { generateDefaultFsentries } from '../../../../util/userProvisioning.js';
import type { OCRDriver } from './OCRDriver.js';
import { OCR_COSTS } from './costs.js';
import textractUsWest2 from '../../providers/aws/ocr/fixtures/textract-us-west-2.json';

// ── SDK mocks ───────────────────────────────────────────────────────
//
// Textract and Mistral are external services; mock at the SDK boundary
// so the driver never reaches AWS / Mistral in tests.

const { textractSendMock, textractCtor } = vi.hoisted(() => ({
    textractSendMock: vi.fn(),
    textractCtor: vi.fn(),
}));

vi.mock('@aws-sdk/client-textract', async () => {
    const actual =
        await vi.importActual<typeof import('@aws-sdk/client-textract')>(
            '@aws-sdk/client-textract',
        );
    return {
        ...actual,
        TextractClient: vi.fn().mockImplementation(function (
            this: Record<string, unknown>,
            opts: unknown,
        ) {
            textractCtor(opts);
            // Lets a test read which region's client sent each command.
            this.region = (opts as { region?: string }).region;
            this.send = textractSendMock;
        }),
    };
});

const { mistralOcrProcessMock, mistralCtor } = vi.hoisted(() => ({
    mistralOcrProcessMock: vi.fn(),
    mistralCtor: vi.fn(),
}));

vi.mock('@mistralai/mistralai', () => ({
    Mistral: vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
        opts: unknown,
    ) {
        mistralCtor(opts);
        this.ocr = { process: mistralOcrProcessMock };
    }),
}));

// -- Textract price lists --
//
// AWS's public price list is the network boundary for Textract pricing.
// Puter files live in the default bucket region (us-west-2, priced from the
// trimmed public fixture); Textract is configured for us-east-1, served
// here at a deliberately different first-tier rate so the two can't be
// confused.

const S3_REGION = 'us-west-2';
const CONFIGURED_REGION = 'us-east-1';
const S3_RATE = 150000;
const CONFIGURED_RATE = 200000;
const TEXTRACT_USAGE = 'aws-textract:detect-document-text:page';

// Regions AWS runs no Textract in, so it publishes no price list for them
// either. The second one's price list request fails here instead.
const NO_TEXTRACT_REGION = 'sa-east-1';
const UNPRICED_REGION = 'af-south-1';

/** The fixture re-published for another region at another first-tier price. */
const textractPriceList = (region: string, usd: string) => {
    const doc = structuredClone(textractUsWest2) as Record<string, any>;
    for (const product of Object.values(doc.products) as any[]) {
        product.attributes.regionCode = region;
    }
    const term = Object.values(doc.terms.OnDemand.GDBP4PSVE9T6ZMUT)[0] as any;
    term.priceDimensions[
        'GDBP4PSVE9T6ZMUT.JRTCKXETXF.SB2VSFF4TP'
    ].pricePerUnit.USD = usd;
    return doc;
};

const priceLists: Record<string, unknown> = {};
const resetPriceLists = () => {
    priceLists[S3_REGION] = textractUsWest2;
    priceLists[CONFIGURED_REGION] = textractPriceList(
        CONFIGURED_REGION,
        '0.0020000000',
    );
};
resetPriceLists();

const PRICE_LIST_PREFIX =
    'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonTextract/current/';
const priceListRequests: string[] = [];
const realFetch = globalThis.fetch;
const priceListFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(PRICE_LIST_PREFIX)) return realFetch(input, init);
    priceListRequests.push(url);
    const region = url.slice(PRICE_LIST_PREFIX.length).split('/')[0]!;
    if (region === UNPRICED_REGION)
        return new Response('unavailable', { status: 503 });
    const doc = priceLists[region];
    return doc ? Response.json(doc) : new Response('missing', { status: 404 });
};

/** Which region's client sent each Textract command, in order. */
const sentRegions = () =>
    textractSendMock.mock.contexts.map(
        (client) => (client as { region?: string }).region,
    );

/** Answers with `response`, except where Textract's hostname doesn't exist. */
const textractAnswering = (response: unknown) =>
    async function (this: { region?: string }) {
        if (
            this.region === NO_TEXTRACT_REGION ||
            this.region === UNPRICED_REGION
        ) {
            throw Object.assign(
                new Error(
                    `getaddrinfo ENOTFOUND textract.${this.region}.amazonaws.com`,
                ),
                { code: 'ENOTFOUND', syscall: 'getaddrinfo' },
            );
        }
        return response;
    };

// ── Test harness ────────────────────────────────────────────────────

let server: PuterServer;
let driver: OCRDriver;
let admitSpy: MockInstance<MeteringService['reserveCreditsIfAffordable']>;
let incrementUsageSpy: MockInstance<MeteringService['incrementUsage']>;

beforeAll(async () => {
    vi.stubGlobal('fetch', priceListFetch);
    server = await setupTestServer({
        providers: {
            'aws-textract': {
                aws: {
                    access_key: 'AKIA-TEST',
                    secret_key: 'secret',
                    region: CONFIGURED_REGION,
                },
            },
            'mistral-ocr': { apiKey: 'mistral-key' },
        },
        // A write can place a file in either region's bucket.
        servers: {
            [NO_TEXTRACT_REGION]: {
                bucket: 'puter-south',
                bucketRegion: NO_TEXTRACT_REGION,
            },
            [UNPRICED_REGION]: {
                bucket: 'puter-cape',
                bucketRegion: UNPRICED_REGION,
            },
        },
    } as never);
    await server.clients.s3
        .get(NO_TEXTRACT_REGION)
        .send(new CreateBucketCommand({ Bucket: 'puter-south' }));
    await server.clients.s3
        .get(UNPRICED_REGION)
        .send(new CreateBucketCommand({ Bucket: 'puter-cape' }));
    driver = server.drivers.aiOcr as unknown as OCRDriver;
});

afterAll(async () => {
    await server?.shutdown();
    vi.unstubAllGlobals();
});

beforeEach(() => {
    textractSendMock.mockReset();
    textractCtor.mockReset();
    mistralOcrProcessMock.mockReset();
    mistralCtor.mockReset();
    // Spy on metering — keep the real impl so its recording side runs,
    // but capture calls so per-test assertions can inspect them.
    admitSpy = vi.spyOn(server.services.metering, 'reserveCreditsIfAffordable');
    incrementUsageSpy = vi.spyOn(server.services.metering, 'incrementUsage');
});

afterEach(() => {
    vi.restoreAllMocks();
});

const makeUser = async (): Promise<{ actor: Actor; userId: number }> => {
    const username = `ocr-${Math.random().toString(36).slice(2, 10)}`;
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

describe('OCRDriver.getReportedCosts', () => {
    it('reports every usage type per page, Textract at the configured region rate', async () => {
        // The configured region's price list loads at startup, off the
        // report's synchronous path.
        await vi.waitFor(() =>
            expect(
                driver
                    .getReportedCosts()
                    .find((c) => c.usageType === TEXTRACT_USAGE)?.ucentsPerUnit,
            ).toBe(CONFIGURED_RATE),
        );
        expect(priceListRequests).toContain(
            `${PRICE_LIST_PREFIX}${CONFIGURED_REGION}/index.json`,
        );

        const reported = driver.getReportedCosts();
        expect(reported).toHaveLength(Object.keys(OCR_COSTS).length);
        for (const [usageType, ucentsPerUnit] of Object.entries(OCR_COSTS)) {
            expect(reported).toContainEqual({
                usageType,
                ucentsPerUnit:
                    usageType === TEXTRACT_USAGE
                        ? CONFIGURED_RATE
                        : ucentsPerUnit,
                unit: 'page',
                source: 'driver:aiOcr',
            });
        }
    });
});

// ── Argument validation ─────────────────────────────────────────────

describe('OCRDriver.recognize argument validation', () => {
    it('returns the canned sample when test_mode is set, bypassing all I/O', async () => {
        const result = await driver.recognize({ test_mode: true });
        // Canned shape from sampleResponse() — no fs, network, or
        // metering should be touched.
        expect((result as { blocks: unknown[] }).blocks?.[0]).toMatchObject({
            type: 'text/puter:sample-output',
            confidence: 1,
        });
        expect(textractSendMock).not.toHaveBeenCalled();
        expect(mistralOcrProcessMock).not.toHaveBeenCalled();
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });

    it('throws 401 when no actor is on the request context', async () => {
        await expect(
            driver.recognize({
                source: dataUrl(Buffer.from('x'), 'image/png'),
            }),
        ).rejects.toMatchObject({ statusCode: 401 });
    });

    it('answers 400 for an option value that cannot be text', async () => {
        await expect(
            driver.recognize({
                source: dataUrl(Buffer.from('x'), 'image/png'),
                imageLimit: { toString: null },
            } as never),
        ).rejects.toMatchObject({
            statusCode: 400,
            legacyCode: 'bad_request',
            message: '`imageLimit` is not a usable value',
        });
    });

    it('throws 400 when neither source nor file is provided', async () => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () => driver.recognize({})),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('throws 400 when an unknown provider is requested', async () => {
        const { actor } = await makeUser();
        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: dataUrl(Buffer.from('x'), 'image/png'),
                    provider: 'totally-not-real',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });
});

// ── AWS Textract ────────────────────────────────────────────────────

describe('OCRDriver.recognize (aws-textract)', () => {
    const sampleTextractResponse = {
        Blocks: [
            { BlockType: 'PAGE' },
            { BlockType: 'LINE', Text: 'hello world', Confidence: 99.5 },
            { BlockType: 'WORD', Text: 'should-be-skipped' },
            { BlockType: 'LAYOUT_TITLE', Confidence: 85 }, // no Text
            { BlockType: 'PAGE' }, // 2 pages
            { BlockType: 'LINE', Text: 'second line', Confidence: 80 },
        ],
    };

    it('throws 402 when the actor does not have enough credits', async () => {
        admitSpy.mockResolvedValueOnce(null);
        const { actor } = await makeUser();

        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: dataUrl(Buffer.from('img'), 'image/png'),
                    provider: 'aws-textract',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 402 });

        // No textract call should have been made when credits are short.
        expect(textractSendMock).not.toHaveBeenCalled();
    });

    it('sends raw bytes when the file is not FS-backed and returns normalised blocks', async () => {
        const { actor } = await makeUser();
        textractSendMock.mockResolvedValueOnce(sampleTextractResponse);

        const buf = Buffer.from('imgdata');
        const result = (await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(buf, 'image/png'),
                provider: 'aws-textract',
            }),
        )) as {
            model: string;
            blocks: Array<{ type: string; text: string; confidence: number }>;
            text: string;
        };

        // Driver issued DetectDocumentTextCommand{ Bytes: <buffer> } — the
        // API billed at the detect-document-text rate, with no paid features.
        const sentCmd = textractSendMock.mock.calls[0]![0];
        expect(sentCmd.constructor.name).toBe('DetectDocumentTextCommand');
        expect(sentCmd.input.Document.Bytes).toEqual(buf);
        expect(sentCmd.input.FeatureTypes).toBeUndefined();

        // Only LINE blocks carry text; each is tagged with its 0-based page.
        expect(result.blocks).toEqual([
            {
                type: 'text/textract:LINE',
                text: 'hello world',
                confidence: 99.5,
                page: 0,
            },
            {
                type: 'text/textract:LINE',
                text: 'second line',
                confidence: 80,
                page: 1,
            },
        ]);
        expect(result.text).toBe('hello world\nsecond line');
        expect(result.model).toBe('aws-textract');
    });

    it('rejects multi-page and unsupported documents with a 400 that names the alternative', async () => {
        const { actor } = await makeUser();
        textractSendMock.mockRejectedValueOnce(
            new UnsupportedDocumentException({
                message: 'Request has unsupported document format',
                $metadata: {},
            }),
        );

        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: dataUrl(Buffer.from('%PDF-1.4'), 'application/pdf'),
                    provider: 'aws-textract',
                }),
            ),
        ).rejects.toMatchObject({
            statusCode: 400,
            message: expect.stringContaining('Mistral OCR model'),
        });
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });

    it('refuses input over the 10 MB Textract limit before any upstream call', async () => {
        const { actor } = await makeUser();
        const oversize = Buffer.alloc(10 * 1024 * 1024 + 1);

        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: dataUrl(oversize, 'image/png'),
                    provider: 'aws-textract',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 413 });
        expect(textractSendMock).not.toHaveBeenCalled();
    });

    /** A Puter file in the default bucket, or in `bucketRegion`'s. */
    const writePuterImage = async (
        bucketRegion?: string,
    ): Promise<{
        actor: Actor;
        path: string;
        bytes: Buffer;
    }> => {
        const { actor, userId } = await makeUser();
        const path = `/${actor.user.username}/scan.png`;
        const bytes = Buffer.from('png-bytes');
        await server.services.fs.write(
            userId,
            {
                fileMetadata: {
                    path,
                    size: bytes.byteLength,
                    contentType: 'image/png',
                },
                fileContent: bytes,
            },
            undefined,
            undefined,
            bucketRegion,
        );
        return { actor, path, bytes };
    };

    it('reads a Puter file straight from S3, never downloading it', async () => {
        const { actor, path } = await writePuterImage();
        const s3Read = vi.spyOn(server.stores.s3Object, 'getObjectStream');
        textractSendMock.mockResolvedValueOnce(sampleTextractResponse);

        await withActor(actor, () =>
            driver.recognize({ source: { path }, provider: 'aws-textract' }),
        );

        const sentCmd = textractSendMock.mock.calls[0]![0];
        expect(sentCmd.input.Document.S3Object).toMatchObject({
            Name: expect.any(String),
        });
        expect(sentCmd.input.Document.Bytes).toBeUndefined();
        expect(s3Read).not.toHaveBeenCalled();
    });

    it('downloads the bytes only when Textract cannot read the S3 object', async () => {
        const { actor, path, bytes } = await writePuterImage();
        const s3Read = vi.spyOn(server.stores.s3Object, 'getObjectStream');
        textractSendMock
            .mockRejectedValueOnce(
                new InvalidS3ObjectException({
                    message: 'unreachable bucket',
                    $metadata: {},
                }),
            )
            .mockResolvedValueOnce(sampleTextractResponse);

        await withActor(actor, () =>
            driver.recognize({ source: { path }, provider: 'aws-textract' }),
        );

        expect(s3Read).toHaveBeenCalledTimes(1);
        expect(
            textractSendMock.mock.calls[1]![0].input.Document.Bytes,
        ).toEqual(bytes);
    });

    it('meters one usage line per detected page at the configured region rate', async () => {
        const { actor } = await makeUser();
        textractSendMock.mockResolvedValueOnce(sampleTextractResponse);

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('img'), 'image/png'),
                provider: 'aws-textract',
            }),
        );

        const usageType = TEXTRACT_USAGE;
        const perPage = CONFIGURED_RATE;
        expect(sentRegions()).toEqual([CONFIGURED_REGION]);
        // sampleTextractResponse has 2 PAGE blocks → bill 2 pages.
        const ocrCalls = incrementUsageSpy.mock.calls.filter(
            ([, type]) => type === usageType,
        );
        expect(ocrCalls).toHaveLength(1);
        const [actorArg, , count, cost] = ocrCalls[0]!;
        expect((actorArg as Actor).user.id).toBe(actor.user.id);
        expect(count).toBe(2);
        expect(cost).toBe(perPage * 2);
    });

    it('treats a response with no PAGE blocks as a single page', async () => {
        const { actor } = await makeUser();
        textractSendMock.mockResolvedValueOnce({
            Blocks: [
                {
                    BlockType: 'LINE',
                    Text: 'just one line',
                    Confidence: 90,
                },
            ],
        });

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('img'), 'image/png'),
                provider: 'aws-textract',
            }),
        );

        const ocrCalls = incrementUsageSpy.mock.calls.filter(
            ([, type]) => type === TEXTRACT_USAGE,
        );
        expect(ocrCalls).toHaveLength(1);
        // pages = pageCount || 1 → bill 1 page when no PAGE block was returned.
        const [, , count, cost] = ocrCalls[0]!;
        expect(count).toBe(1);
        expect(cost).toBe(CONFIGURED_RATE);
    });

    describe('regional pricing', () => {
        const onePage = { Blocks: [{ BlockType: 'PAGE' }] };
        const checkedCosts = () =>
            admitSpy.mock.calls.map(([, cost]) => cost);
        const textractCharges = () =>
            incrementUsageSpy.mock.calls
                .filter(([, type]) => type === TEXTRACT_USAGE)
                .map(([, , count, cost]) => [count, cost]);
        const recognizeFile = (actor: Actor, path: string) =>
            withActor(actor, () =>
                driver.recognize({
                    source: { path },
                    provider: 'aws-textract',
                }),
            );

        // Cached price lists only refetch once their lifetime passes, so
        // tests that change prices move the clock past it.
        const realDateNow = Date.now.bind(Date);
        let clockOffset = 0;
        const outliveCachedPrices = () => {
            clockOffset += 60 * 60 * 1000;
            vi.spyOn(Date, 'now').mockImplementation(
                () => realDateNow() + clockOffset,
            );
        };
        /** Puts both regions back on their published prices for later tests. */
        const restorePrices = async () => {
            resetPriceLists();
            outliveCachedPrices();
            const { actor, path } = await writePuterImage();
            textractSendMock.mockResolvedValueOnce(onePage);
            await recognizeFile(actor, path);
        };

        it('bills a direct S3 read at the bucket region rate, holding enough for either region', async () => {
            const { actor, path } = await writePuterImage();
            textractSendMock.mockResolvedValueOnce(onePage);

            await recognizeFile(actor, path);

            expect(sentRegions()).toEqual([S3_REGION]);
            expect(checkedCosts()).toEqual([
                Math.max(S3_RATE, CONFIGURED_RATE),
            ]);
            expect(textractCharges()).toEqual([[1, S3_RATE]]);
        });

        it('bills the configured region rate when Textract falls back to the bytes', async () => {
            const { actor, path } = await writePuterImage();
            textractSendMock
                .mockRejectedValueOnce(
                    new InvalidS3ObjectException({
                        message: 'unreachable bucket',
                        $metadata: {},
                    }),
                )
                .mockResolvedValueOnce(onePage);

            await recognizeFile(actor, path);

            expect(sentRegions()).toEqual([S3_REGION, CONFIGURED_REGION]);
            expect(checkedCosts()).toEqual([CONFIGURED_RATE]);
            expect(textractCharges()).toEqual([[1, CONFIGURED_RATE]]);
        });

        it('sends a file stored where AWS runs no Textract to the configured region as bytes', async () => {
            const { actor, path, bytes } =
                await writePuterImage(NO_TEXTRACT_REGION);
            textractSendMock.mockImplementation(textractAnswering(onePage));

            await recognizeFile(actor, path);

            // The region's missing price list settles it before any call.
            expect(sentRegions()).toEqual([CONFIGURED_REGION]);
            expect(
                textractSendMock.mock.calls[0]![0].input.Document.Bytes,
            ).toEqual(bytes);
            expect(checkedCosts()).toEqual([CONFIGURED_RATE]);
            expect(textractCharges()).toEqual([[1, CONFIGURED_RATE]]);
        });

        it('sends the bytes to the configured region when the bucket region has no Textract host to resolve', async () => {
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { actor, path, bytes } =
                await writePuterImage(UNPRICED_REGION);
            textractSendMock.mockImplementation(textractAnswering(onePage));

            await recognizeFile(actor, path);

            expect(sentRegions()).toEqual([UNPRICED_REGION, CONFIGURED_REGION]);
            expect(
                textractSendMock.mock.calls[1]![0].input.Document.Bytes,
            ).toEqual(bytes);
            expect(textractCharges()).toEqual([[1, CONFIGURED_RATE]]);
        });

        it('surfaces any other failure from a bucket region that runs Textract', async () => {
            const { actor, path } = await writePuterImage();
            textractSendMock.mockRejectedValueOnce(
                Object.assign(new Error('socket hang up'), {
                    code: 'ECONNRESET',
                }),
            );

            await expect(recognizeFile(actor, path)).rejects.toThrow(
                'socket hang up',
            );
            expect(sentRegions()).toEqual([S3_REGION]);
            expect(textractCharges()).toEqual([]);
        });

        it('holds the bucket region rate when it is the higher of the two', async () => {
            const { actor, path } = await writePuterImage();
            priceLists[S3_REGION] = textractPriceList(
                S3_REGION,
                '0.0030000000',
            );
            outliveCachedPrices();
            try {
                textractSendMock.mockResolvedValueOnce(onePage);
                await recognizeFile(actor, path);

                expect(checkedCosts()).toEqual([300000]);
                expect(textractCharges()).toEqual([[1, 300000]]);
            } finally {
                await restorePrices();
            }
        });

        it('prices the regional hold at the AI cost factor', async () => {
            const { actor, path } = await writePuterImage();
            textractSendMock.mockResolvedValueOnce(onePage);
            const doubled = (_key: string, event: { factor: number }) => {
                event.factor = 2;
            };
            server.clients.event.on('ai.cost.factor.*', doubled);
            try {
                await recognizeFile(actor, path);
            } finally {
                server.clients.event.off('ai.cost.factor.*', doubled);
            }

            expect(checkedCosts()).toEqual([CONFIGURED_RATE * 2]);
        });

        it('charges the rates captured before the call even when prices refresh mid-call', async () => {
            const { actor, path } = await writePuterImage();
            const { actor: other } = await makeUser();
            try {
                textractSendMock
                    .mockImplementationOnce(async () => {
                        // The configured region's price rises and its cache
                        // expires while this call runs; another call sees it.
                        priceLists[CONFIGURED_REGION] = textractPriceList(
                            CONFIGURED_REGION,
                            '0.0030000000',
                        );
                        outliveCachedPrices();
                        await withActor(other, () =>
                            driver.recognize({
                                source: dataUrl(
                                    Buffer.from('img'),
                                    'image/png',
                                ),
                                provider: 'aws-textract',
                            }),
                        );
                        throw new InvalidS3ObjectException({
                            message: 'unreachable bucket',
                            $metadata: {},
                        });
                    })
                    .mockResolvedValueOnce(onePage)
                    .mockResolvedValueOnce(onePage);

                await recognizeFile(actor, path);

                expect(checkedCosts()).toEqual([CONFIGURED_RATE, 300000]);
                // The concurrent call pays the new rate; this one falls back
                // to the configured region at the rate it held for.
                expect(textractCharges()).toEqual([
                    [1, 300000],
                    [1, CONFIGURED_RATE],
                ]);
                expect(sentRegions()).toEqual([
                    S3_REGION,
                    CONFIGURED_REGION,
                    CONFIGURED_REGION,
                ]);
            } finally {
                await restorePrices();
            }
        });

        it('never fetches Textract prices for a Mistral call', async () => {
            const { actor } = await makeUser();
            const before = priceListRequests.length;
            mistralOcrProcessMock.mockResolvedValueOnce({ pages: [] });

            await withActor(actor, () =>
                driver.recognize({
                    source: dataUrl(Buffer.from('img'), 'image/png'),
                    provider: 'mistral',
                }),
            );

            expect(priceListRequests).toHaveLength(before);
        });
    });
});

// ── Mistral OCR ─────────────────────────────────────────────────────

describe('OCRDriver.recognize (mistral)', () => {
    const bboxSchema = { type: 'object', properties: {} };
    const docSchema = {
        type: 'object',
        properties: { total: { type: 'string' } },
    };

    it('throws 402 when the actor does not have enough credits', async () => {
        admitSpy.mockResolvedValueOnce(null);
        const { actor } = await makeUser();

        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: dataUrl(Buffer.from('img'), 'image/png'),
                    provider: 'mistral',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 402 });

        // The paid Mistral call must not happen when credits are short.
        expect(mistralOcrProcessMock).not.toHaveBeenCalled();
    });

    it.each([
        ['a count past the page limit', 5000, 1000],
        ['a count that is not a number', '7', 2],
        ['a negative count', -3, 2],
    ])('bills %s as pages a document can have', async (_, reported, billed) => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValueOnce({
            model: 'mistral-ocr-latest',
            pages: [{ index: 0, markdown: 'a' }, { index: 1, markdown: 'b' }],
            usageInfo: { pagesProcessed: reported },
        });

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('imgdata'), 'image/png'),
                provider: 'mistral',
            }),
        );

        const [, , pages] = incrementUsageSpy.mock.calls.find(
            ([, type]) => type === 'mistral-ocr:mistral-ocr-4-1:page',
        )!;
        expect(pages).toBe(billed);
    });

    it('packages an image as an image_url chunk with a base64 data URL', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValueOnce({
            model: 'mistral-ocr-latest',
            pages: [],
            usageInfo: { pagesProcessed: 1 },
        });

        const buf = Buffer.from('imgdata');
        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(buf, 'image/png'),
                provider: 'mistral',
            }),
        );

        const payload = mistralOcrProcessMock.mock.calls[0]![0];
        // The floating alias is pinned to the model the catalog prices.
        expect(payload.model).toBe('mistral-ocr-4-1');
        // Mistral's SDK uses camelCase imageUrl on this chunk shape.
        expect(payload.document).toEqual({
            type: 'image_url',
            imageUrl: { url: dataUrl(buf, 'image/png') },
        });
    });

    it('packages a PDF as a document_url chunk preserving the original filename', async () => {
        const { actor, userId } = await makeUser();
        // Write a real PDF so the fsEntry carries the filename verbatim.
        const buf = Buffer.from('%PDF-data');
        await server.services.fs.write(userId, {
            fileMetadata: {
                path: `/${actor.user.username}/spec.pdf`,
                size: buf.byteLength,
                contentType: 'application/pdf',
            },
            fileContent: buf,
        });

        mistralOcrProcessMock.mockResolvedValueOnce({
            pages: [],
            usageInfo: { pagesProcessed: 1 },
        });

        await withActor(actor, () =>
            driver.recognize({
                source: { path: `/${actor.user.username}/spec.pdf` },
                provider: 'mistral',
            }),
        );

        const payload = mistralOcrProcessMock.mock.calls[0]![0];
        // PDFs get the document_url chunk with documentName = filename.
        expect(payload.document.type).toBe('document_url');
        expect(payload.document.documentName).toBe('spec.pdf');
        expect(payload.document.documentUrl).toMatch(
            /^data:application\/pdf;base64,/,
        );
    });

    it('sends non-image documents such as DOCX as a document_url chunk', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValueOnce({ pages: [] });
        const docx =
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('PK'), docx),
                provider: 'mistral',
            }),
        );

        const payload = mistralOcrProcessMock.mock.calls[0]![0];
        expect(payload.document.type).toBe('document_url');
        expect(payload.document.documentUrl).toMatch(/^data:application\/vnd/);
    });

    it('sends untyped PDF bytes as a document and untyped other bytes as an image', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValue({ pages: [] });

        for (const bytes of ['%PDF-1.7', 'png-ish']) {
            await withActor(actor, () =>
                driver.recognize({
                    source: dataUrl(
                        Buffer.from(bytes),
                        'application/octet-stream',
                    ),
                    provider: 'mistral',
                }),
            );
        }

        const [pdfCall, imageCall] = mistralOcrProcessMock.mock.calls;
        expect(pdfCall![0].document.type).toBe('document_url');
        expect(imageCall![0].document.type).toBe('image_url');
    });

    it('forwards page filters and annotation options to Mistral when supplied', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValueOnce({
            pages: [],
            usageInfo: { pagesProcessed: 1 },
        });

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('x'), 'application/pdf'),
                provider: 'mistral',
                pages: [0, 2],
                includeImageBase64: true,
                imageLimit: 10,
                imageMinSize: 64,
                // REST spelling and SDK spelling are both accepted.
                bboxAnnotationFormat: {
                    type: 'json_schema',
                    json_schema: { name: 'bbox', schema: bboxSchema },
                },
                documentAnnotationFormat: {
                    type: 'json_schema',
                    jsonSchema: {
                        name: 'doc',
                        schemaDefinition: docSchema,
                        strict: true,
                    },
                },
                documentAnnotationPrompt: 'Extract the invoice fields',
                tableFormat: 'html',
                extractHeader: true,
                extractFooter: false,
            }),
        );

        const payload = mistralOcrProcessMock.mock.calls[0]![0];
        expect(payload.pages).toEqual([0, 2]);
        expect(payload.includeImageBase64).toBe(true);
        expect(payload.imageLimit).toBe(10);
        expect(payload.imageMinSize).toBe(64);
        expect(payload.bboxAnnotationFormat).toEqual({
            type: 'json_schema',
            jsonSchema: { name: 'bbox', schemaDefinition: bboxSchema },
        });
        expect(payload.documentAnnotationFormat).toEqual({
            type: 'json_schema',
            jsonSchema: {
                name: 'doc',
                schemaDefinition: docSchema,
                strict: true,
            },
        });
        expect(payload.documentAnnotationPrompt).toBe(
            'Extract the invoice fields',
        );
        expect(payload.tableFormat).toBe('html');
        expect(payload.extractHeader).toBe(true);
        expect(payload.extractFooter).toBe(false);
    });

    it.each([
        ['documentAnnotationFormat', { schema: 'doc' }],
        ['documentAnnotationFormat', 'json'],
        ['bboxAnnotationFormat', { type: 'json_object' }],
        ['tableFormat', 'csv'],
    ])('rejects an invalid %s before calling Mistral', async (name, value) => {
        const { actor } = await makeUser();

        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: dataUrl(Buffer.from('x'), 'application/pdf'),
                    provider: 'mistral',
                    [name]: value,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(mistralOcrProcessMock).not.toHaveBeenCalled();
    });

    it('normalises the response: each markdown line becomes a LINE block on its source page', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValueOnce({
            model: 'mistral-ocr-latest',
            pages: [
                {
                    index: 0,
                    markdown: '# Title\nLine 1\n\n  Line 2  ',
                },
                { index: 1, markdown: 'page two only line' },
            ],
            usageInfo: { pagesProcessed: 2 },
        });

        const result = (await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('x'), 'application/pdf'),
                provider: 'mistral',
            }),
        )) as {
            blocks: Array<{ type: string; text: string; page?: number }>;
            text: string;
            model: string;
            usage_info: unknown;
        };

        expect(result.model).toBe('mistral-ocr-latest');
        // Blank lines get filtered, surrounding whitespace trimmed,
        // each non-empty line becomes its own LINE block on the
        // markdown's source page index.
        expect(result.blocks).toEqual([
            { type: 'text/mistral:LINE', text: '# Title', page: 0 },
            { type: 'text/mistral:LINE', text: 'Line 1', page: 0 },
            { type: 'text/mistral:LINE', text: 'Line 2', page: 0 },
            {
                type: 'text/mistral:LINE',
                text: 'page two only line',
                page: 1,
            },
        ]);
        // Joined plain text mirrors the LINE blocks.
        expect(result.text).toBe(
            '# Title\nLine 1\nLine 2\npage two only line',
        );
        // usage_info is renamed snake_case for our public response shape.
        expect(result.usage_info).toEqual({ pagesProcessed: 2 });
    });

    it('returns the document annotation Mistral produced', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValueOnce({
            model: 'mistral-ocr-4-1',
            pages: [{ index: 0, markdown: 'Total: 42' }],
            documentAnnotation: '{"total": "42"}',
            usageInfo: { pagesProcessed: 1 },
        });

        const result = (await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('x'), 'application/pdf'),
                provider: 'mistral',
                documentAnnotationFormat: {
                    type: 'json_schema',
                    json_schema: { name: 'doc', schema: docSchema },
                },
            }),
        )) as { document_annotation?: string; text: string };

        expect(result.document_annotation).toBe('{"total": "42"}');
        expect(result.text).toBe('Total: 42');
    });

    it('answers 400 when the Mistral SDK refuses the options before sending', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockRejectedValueOnce(
            new SDKValidationError('Input validation failed', new Error(), {}),
        );

        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: dataUrl(Buffer.from('x'), 'application/pdf'),
                    provider: 'mistral',
                    pages: true,
                } as never),
            ),
        ).rejects.toMatchObject({
            statusCode: 400,
            legacyCode: 'bad_request',
        });
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });

    it('meters per-page Mistral OCR usage from costs.ts', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValueOnce({
            pages: [
                { index: 0, markdown: 'a' },
                { index: 1, markdown: 'b' },
            ],
            usageInfo: { pagesProcessed: 2 },
        });

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('x'), 'application/pdf'),
                provider: 'mistral',
            }),
        );

        const ocrCalls = incrementUsageSpy.mock.calls.filter(
            ([, type]) => type === 'mistral-ocr:mistral-ocr-4-1:page',
        );
        expect(ocrCalls).toHaveLength(1);
        const [, , count, cost] = ocrCalls[0]!;
        expect(count).toBe(2);
        expect(cost).toBe(OCR_COSTS['mistral-ocr:mistral-ocr-4-1:page'] * 2);
    });

    it('also meters annotations when bboxAnnotationFormat or documentAnnotationFormat is requested', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValueOnce({
            pages: [{ index: 0, markdown: 'a' }],
            usageInfo: { pagesProcessed: 1 },
        });

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(buildPdf(1), 'application/pdf'),
                provider: 'mistral',
                bboxAnnotationFormat: {
                    type: 'json_schema',
                    json_schema: { name: 'bbox', schema: bboxSchema },
                },
            }),
        );

        const pageType = 'mistral-ocr:mistral-ocr-4-1:page';
        const annotationType = 'mistral-ocr:mistral-ocr-4-1:annotations:page';
        // The pre-flight covers the page plus its annotation.
        expect(admitSpy.mock.calls[0]![1]).toBe(
            OCR_COSTS[pageType] + OCR_COSTS[annotationType],
        );
        const ocrCalls = incrementUsageSpy.mock.calls.filter(
            ([, type]) => type === pageType,
        );
        const annotationCalls = incrementUsageSpy.mock.calls.filter(
            ([, type]) => type === annotationType,
        );
        expect(ocrCalls).toHaveLength(1);
        expect(annotationCalls).toHaveLength(1);
        expect(ocrCalls[0]![2]).toBe(1);
        expect(ocrCalls[0]![3]).toBe(OCR_COSTS[pageType]);
        expect(annotationCalls[0]![2]).toBe(1);
        expect(annotationCalls[0]![3]).toBe(OCR_COSTS[annotationType]);
    });

    it('bills OCR 3 at its own rate', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValueOnce({
            pages: [{ index: 0, markdown: 'a' }],
            usageInfo: { pagesProcessed: 1 },
        });

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('x'), 'application/pdf'),
                model: 'mistral-ocr-3',
            }),
        );

        expect(mistralOcrProcessMock.mock.calls[0]![0].model).toBe(
            'mistral-ocr-2512',
        );
        const [, type, count, cost] = incrementUsageSpy.mock.calls[0]!;
        expect(type).toBe('mistral-ocr:mistral-ocr-2512:page');
        expect(count).toBe(1);
        expect(cost).toBe(OCR_COSTS['mistral-ocr:mistral-ocr-2512:page']);
    });
});

// ── Credit pre-flight ───────────────────────────────────────────────

describe('OCRDriver credit pre-flight', () => {
    const pageType = 'mistral-ocr:mistral-ocr-4-1:page';
    const perPage = OCR_COSTS[pageType];
    const pdfSource = (buffer: Buffer) => dataUrl(buffer, 'application/pdf');
    const checkedCosts = () => admitSpy.mock.calls.map(([, cost]) => cost);
    const outstandingHolds = (actor: Actor) =>
        server.stores.creditHold.outstanding(actor.user.uuid!);

    it('checks and holds credits for every page of a multi-page PDF', async () => {
        const { actor } = await makeUser();
        const before = await server.services.metering.getRemainingUsage(actor);
        let remainingDuringCall: number | undefined;
        mistralOcrProcessMock.mockImplementationOnce(async () => {
            remainingDuringCall =
                await server.services.metering.getRemainingUsage(actor);
            return { pages: [], usageInfo: { pagesProcessed: 12 } };
        });

        await withActor(actor, () =>
            driver.recognize({
                source: pdfSource(buildPdf(12)),
                provider: 'mistral',
            }),
        );

        expect(checkedCosts()).toEqual([perPage * 12]);
        // Concurrent calls see the whole document's cost while it runs.
        expect(remainingDuringCall).toBe(before - perPage * 12);
        // The hold stays until the usage write lands.
        await vi.waitFor(async () =>
            expect(await outstandingHolds(actor)).toBe(0),
        );
        // Billing still follows the pages the provider reports.
        const [, , count, cost] = incrementUsageSpy.mock.calls.find(
            ([, type]) => type === pageType,
        )!;
        expect(count).toBe(12);
        expect(cost).toBe(perPage * 12);
    });

    it('prices the hold at the AI cost factor', async () => {
        const { actor } = await makeUser();
        const doubled = (_key: string, event: { factor: number }) => {
            event.factor = 2;
        };
        server.clients.event.on('ai.cost.factor.*', doubled);
        try {
            await withActor(actor, () =>
                driver.recognize({
                    source: pdfSource(buildPdf(3)),
                    provider: 'mistral',
                }),
            );
        } finally {
            server.clients.event.off('ai.cost.factor.*', doubled);
        }

        expect(checkedCosts()).toEqual([perPage * 3 * 2]);
    });

    it('refuses with 402 a PDF the balance cannot cover, even when one page fits', async () => {
        const { actor } = await makeUser();
        const remaining =
            await server.services.metering.getRemainingUsage(actor);
        const affordablePages = Math.floor(remaining / perPage);
        expect(affordablePages).toBeGreaterThanOrEqual(1);
        expect(affordablePages).toBeLessThan(1000);

        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: pdfSource(buildPdf(affordablePages + 1)),
                    provider: 'mistral',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 402 });
        expect(mistralOcrProcessMock).not.toHaveBeenCalled();
        expect(await outstandingHolds(actor)).toBe(0);
    });

    it('rejects a zero-balance actor before estimating pages or holding credits', async () => {
        const { actor } = await makeUser();
        const noUsage = vi
            .spyOn(server.services.metering, 'hasAnyUsageCached')
            .mockResolvedValueOnce(false);

        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: pdfSource(buildPdf(5)),
                    provider: 'mistral',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 402 });

        // The estimate/hold path never ran.
        expect(admitSpy).not.toHaveBeenCalled();
        expect(mistralOcrProcessMock).not.toHaveBeenCalled();
        noUsage.mockRestore();
    });

    it('releases the hold when the provider fails', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockRejectedValueOnce(new Error('upstream down'));

        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: pdfSource(buildPdf(3)),
                    provider: 'mistral',
                }),
            ),
        ).rejects.toThrow('upstream down');
        expect(await outstandingHolds(actor)).toBe(0);
    });

    it('counts PDFs packed in object streams', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValueOnce({ pages: [] });

        await withActor(actor, () =>
            driver.recognize({
                source: pdfSource(buildPdf(8, { objectStream: true })),
                provider: 'mistral',
            }),
        );

        expect(checkedCosts()).toEqual([perPage * 8]);
    });

    it('estimates a page selection, capped by the document', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValue({ pages: [] });
        const source = pdfSource(buildPdf(20));

        for (const pages of [
            [0, 2, 2, 5],
            Array.from({ length: 50 }, (_, i) => i),
            [],
        ]) {
            await withActor(actor, () =>
                driver.recognize({ source, provider: 'mistral', pages }),
            );
        }

        // Duplicates count once; an empty selection reads the whole document.
        expect(checkedCosts()).toEqual([
            perPage * 3,
            perPage * 20,
            perPage * 20,
        ]);
    });

    describe('a document whose pages it cannot count', () => {
        // A PDF whose page tree is hidden in an unreadable stream.
        const unreadablePdf = Buffer.alloc(256 * 1024, 0xff);
        unreadablePdf.write('%PDF-1.7\n', 'latin1');
        const docx = dataUrl(
            Buffer.alloc(64 * 1024),
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        );
        const recognize = (actor: Actor, source: unknown, pages?: number[]) =>
            withActor(actor, () =>
                driver.recognize({
                    source,
                    provider: 'mistral',
                    ...(pages ? { pages } : {}),
                }),
            );
        const sentPages = () =>
            mistralOcrProcessMock.mock.calls.map(([payload]) => payload.pages);
        const remainingPages = (pages: number) =>
            vi
                .spyOn(server.services.metering, 'getRemainingUsage')
                .mockResolvedValue(perPage * pages + perPage - 1);

        it('holds the page limit when the balance covers it', async () => {
            const { actor } = await makeUser();
            mistralOcrProcessMock.mockResolvedValue({ pages: [] });
            remainingPages(5000);
            admitSpy.mockImplementation((who, amount, opts) =>
                server.services.metering.reserveCredits(who, amount, opts),
            );

            await recognize(actor, pdfSource(unreadablePdf));
            await recognize(actor, docx);

            expect(checkedCosts()).toEqual([perPage * 1000, perPage * 1000]);
            expect(sentPages()).toEqual([undefined, undefined]);
        });

        it('reads only as many leading pages as the balance covers', async () => {
            const { actor } = await makeUser();
            mistralOcrProcessMock.mockResolvedValue({ pages: [] });
            remainingPages(7);

            await recognize(actor, pdfSource(unreadablePdf));
            await recognize(actor, docx);

            expect(checkedCosts()).toEqual([perPage * 7, perPage * 7]);
            expect(sentPages()).toEqual([
                [0, 1, 2, 3, 4, 5, 6],
                [0, 1, 2, 3, 4, 5, 6],
            ]);
        });

        it('refuses when the balance does not cover one page', async () => {
            const { actor } = await makeUser();
            remainingPages(0);

            await expect(
                recognize(actor, pdfSource(unreadablePdf)),
            ).rejects.toMatchObject({ statusCode: 402 });
            expect(mistralOcrProcessMock).not.toHaveBeenCalled();
        });

        it('holds only the selected pages', async () => {
            const { actor } = await makeUser();
            mistralOcrProcessMock.mockResolvedValue({ pages: [] });

            await recognize(actor, pdfSource(unreadablePdf), [0, 1, 2]);

            expect(checkedCosts()).toEqual([perPage * 3]);
            expect(sentPages()).toEqual([[0, 1, 2]]);
        });
    });

    it('counts an image, and any Textract input, as one page', async () => {
        const { actor } = await makeUser();
        mistralOcrProcessMock.mockResolvedValue({ pages: [] });
        textractSendMock.mockResolvedValue({ Blocks: [{ BlockType: 'PAGE' }] });

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.alloc(2 * 1024 * 1024), 'image/png'),
                provider: 'mistral',
            }),
        );
        // Textract's synchronous API reads single-page documents only.
        await withActor(actor, () =>
            driver.recognize({
                source: pdfSource(buildPdf(30)),
                provider: 'aws-textract',
            }),
        );

        expect(checkedCosts()).toEqual([perPage, CONFIGURED_RATE]);
    });
});

// ── Default provider selection ──────────────────────────────────────

describe('OCRDriver provider aliases', () => {
    it.each([
        ['aws', 'textract'],
        ['textract', 'textract'],
        ['aws-textract', 'textract'],
        ['mistral', 'mistral'],
        ['mistral-ocr', 'mistral'],
    ])('routes provider %s to the %s backend', async (provider, expected) => {
        const { actor } = await makeUser();
        textractSendMock.mockResolvedValueOnce({
            Blocks: [{ BlockType: 'PAGE' }],
        });
        mistralOcrProcessMock.mockResolvedValueOnce({
            pages: [{ index: 0, markdown: 'hi' }],
        });

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('img'), 'image/png'),
                provider,
            }),
        );

        if (expected === 'textract') {
            expect(textractSendMock).toHaveBeenCalledTimes(1);
            expect(mistralOcrProcessMock).not.toHaveBeenCalled();
        } else {
            expect(mistralOcrProcessMock).toHaveBeenCalledTimes(1);
            expect(textractSendMock).not.toHaveBeenCalled();
        }
    });
});

describe('OCRDriver model routing', () => {
    it.each([
        ['aws-textract', 'textract'],
        ['textract', 'textract'],
        ['mistral-ocr-latest', 'mistral'],
        ['mistral-ocr-4-1', 'mistral'],
        ['MISTRAL-OCR-2512', 'mistral'],
    ])('model %s alone selects the %s backend', async (model, expected) => {
        const { actor } = await makeUser();
        textractSendMock.mockResolvedValueOnce({
            Blocks: [{ BlockType: 'PAGE' }],
        });
        mistralOcrProcessMock.mockResolvedValueOnce({ pages: [] });

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('img'), 'image/png'),
                model,
            }),
        );

        if (expected === 'textract') {
            expect(textractSendMock).toHaveBeenCalledTimes(1);
            expect(mistralOcrProcessMock).not.toHaveBeenCalled();
        } else {
            expect(mistralOcrProcessMock).toHaveBeenCalledTimes(1);
            expect(textractSendMock).not.toHaveBeenCalled();
        }
    });

    it.each([
        [{ model: 'mistral-ocr-2503' }, 'no longer available'],
        [{ model: 'mistral-ocr-2505' }, 'no longer available'],
        [{ model: 'mistral-ocr-4-0' }, 'no longer available'],
        [{ model: 'gpt-4o' }, 'Unknown OCR model'],
        [{ model: '' }, 'non-empty string'],
        [
            { model: 'mistral-ocr-latest', provider: 'aws-textract' },
            'not served by provider',
        ],
    ])('rejects %j with a 400 before any upstream call', async (args, message) => {
        const { actor } = await makeUser();

        await expect(
            withActor(actor, () =>
                driver.recognize({
                    source: dataUrl(Buffer.from('img'), 'image/png'),
                    ...args,
                }),
            ),
        ).rejects.toMatchObject({
            statusCode: 400,
            message: expect.stringContaining(message),
        });
        expect(textractSendMock).not.toHaveBeenCalled();
        expect(mistralOcrProcessMock).not.toHaveBeenCalled();
    });
});

describe('OCRDriver default provider selection', () => {
    it('defaults to aws-textract when both providers are configured', async () => {
        const { actor } = await makeUser();
        textractSendMock.mockResolvedValueOnce({
            Blocks: [{ BlockType: 'PAGE' }],
        });

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('img'), 'image/png'),
            }),
        );

        // No `provider` arg → AWS (preferred default) is hit, not Mistral.
        expect(textractSendMock).toHaveBeenCalledTimes(1);
        expect(mistralOcrProcessMock).not.toHaveBeenCalled();
    });
});

describe('OCRDriver.recognize request log', () => {
    it('logs the resolved model with the source summarized', async () => {
        const { actor } = await makeUser();
        textractSendMock.mockResolvedValueOnce({ Blocks: [] });
        const emit = vi.spyOn(server.clients.event, 'emit');
        const source = dataUrl(Buffer.from('imgdata'), 'image/png');

        await withActor(actor, () =>
            driver.recognize({ source, provider: 'aws-textract' }),
        );

        expect(emit).toHaveBeenCalledWith(
            'ai.log.media',
            expect.objectContaining({
                kind: 'ocr',
                actor,
                model_used: expect.any(String),
                service_used: 'aws-textract',
                parameters: expect.objectContaining({
                    source: `[data URI image/png, ${source.length} chars]`,
                }),
            }),
            {},
        );
    });
});

describe('OCRDriver.recognize request cost', () => {
    it('reports the pages it meters under the logged request', async () => {
        const { actor } = await makeUser();
        textractSendMock.mockResolvedValueOnce({
            Blocks: [{ BlockType: 'PAGE' }, { BlockType: 'PAGE' }],
        });
        const emit = vi.spyOn(server.clients.event, 'emit');

        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('imgdata'), 'image/png'),
                provider: 'aws-textract',
            }),
        );

        const events = (key: string) =>
            emit.mock.calls
                .filter(([k]) => k === key)
                .map(([, event]) => event as Record<string, unknown>);
        const [logged] = events('ai.log.media');
        const costs = events('ai.log.media.cost');
        expect(costs.length).toBeGreaterThan(0);
        for (const cost of costs) {
            expect(cost.completionId).toBe(logged!.completionId);
            expect(cost.ucents).toBeGreaterThan(0);
        }
    });
});

describe('OCRDriver.recognize (mistral) unread usage fields', () => {
    const unread = (path: string) =>
        `[ai-chat] usage field ${path} on mistral-ocr:mistral-ocr-4-1 is not read by metering`;
    const recognizeWith = async (
        actor: Actor,
        usageInfo: Record<string, number>,
    ) => {
        mistralOcrProcessMock.mockResolvedValueOnce({
            model: 'mistral-ocr-latest',
            pages: [{ index: 0, markdown: 'a' }],
            usageInfo,
        });
        await withActor(actor, () =>
            driver.recognize({
                source: dataUrl(Buffer.from('imgdata'), 'image/png'),
                provider: 'mistral',
            }),
        );
    };
    const pageCharges = () =>
        incrementUsageSpy.mock.calls.filter(
            ([, type]) => type === 'mistral-ocr:mistral-ocr-4-1:page',
        );

    it('stays quiet for a usage of only the fields metering reads', async () => {
        const { actor } = await makeUser();
        expect(
            await unreadUsageWarnings(() =>
                recognizeWith(actor, { pagesProcessed: 1 }),
            ),
        ).toEqual([]);
    });

    it('names the documented fields metering does not read', async () => {
        const { actor } = await makeUser();
        expect(
            await unreadUsageWarnings(() =>
                recognizeWith(actor, { pagesProcessed: 1, docSizeBytes: 3 }),
            ),
        ).toEqual([unread('docSizeBytes')]);
    });

    it('warns once about an unknown count and charges the same', async () => {
        const { actor } = await makeUser();
        await recognizeWith(actor, { pagesProcessed: 1 });
        const [plain] = pageCharges();
        incrementUsageSpy.mockClear();
        const warnings = await unreadUsageWarnings(async () => {
            await recognizeWith(actor, { pagesProcessed: 1, probePages: 2 });
            await recognizeWith(actor, { pagesProcessed: 1, probePages: 2 });
        });
        expect(warnings).toEqual([unread('probePages')]);
        expect(pageCharges()).toEqual([plain, plain]);
    });
});
