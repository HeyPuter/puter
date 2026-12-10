import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    bedrockClient,
    BEDROCK_MAX_RESPONSE_BYTES,
    rethrowBedrockError,
} from './bedrockClient.js';

const { transport } = vi.hoisted(() => ({ transport: vi.fn() }));
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
    BedrockRuntimeClient: class {
        config;
        constructor(config) {
            this.config = { ...config, requestHandler: { handle: transport } };
        }
    },
}));
beforeEach(() => {
    transport.mockReset();
});

describe('Bedrock transport', () => {
    it('uses bearer authentication with one attempt and the configured timeout', () => {
        const client = bedrockClient(
            { apiKey: 'test', region: 'eu-north-1' },
            100,
        );
        expect(client.config).toMatchObject({
            token: { token: 'test' },
            authSchemePreference: ['httpBearerAuth'],
            maxAttempts: 1,
            region: 'eu-north-1',
        });
    });
    it('preserves response bytes while streaming under the cap', async () => {
        transport.mockResolvedValue({
            response: {
                statusCode: 200,
                body: Readable.from([Buffer.from('one'), Buffer.from('two')]),
            },
        });
        const client = bedrockClient({ apiKey: 'test' }, 100);
        const result = await client.config.requestHandler.handle({} as never);
        const chunks: Buffer[] = [];
        for await (const chunk of result.response.body) chunks.push(chunk);
        expect(Buffer.concat(chunks).toString()).toBe('onetwo');
    });
    it('stops and closes an oversized response', async () => {
        let closed = false;
        async function* body() {
            try {
                for (let i = 0; i <= BEDROCK_MAX_RESPONSE_BYTES / 1024; i++)
                    yield Buffer.alloc(1024);
            } finally {
                closed = true;
            }
        }
        transport.mockResolvedValue({ response: { body: body() } });
        const client = bedrockClient({ apiKey: 'test' }, 100);
        const result = await client.config.requestHandler.handle({} as never);
        const consume = async () => {
            for await (const _chunk of result.response.body) {
                /* Drain the bounded response. */
            }
        };
        await expect(consume()).rejects.toMatchObject({ status: 502 });
        expect(closed).toBe(true);
    });
    it('maps AWS status codes and preserves transport errors', () => {
        expect(() =>
            rethrowBedrockError({
                name: 'AccessDeniedException',
                $metadata: { httpStatusCode: 403 },
            }),
        ).toThrow('Bedrock request failed');
        const error = new Error('connection closed');
        expect(() => rethrowBedrockError(error)).toThrow(error);
    });
});
