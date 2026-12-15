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

import { Readable } from 'node:stream';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { UpstreamResponseError } from '../../../util/upstreamErrors.js';

export interface BedrockConfig {
    apiKey: string;
    apiBaseUrl?: string;
    region?: string;
    inferenceProfilePrefix?: 'us' | 'eu' | 'apac' | '';
}

export const BEDROCK_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export const bedrockClient = (
    config: BedrockConfig,
    timeoutMs: number,
): BedrockRuntimeClient => {
    const client = new BedrockRuntimeClient({
        region: config.region ?? 'us-east-1',
        token: { token: config.apiKey },
        authSchemePreference: ['httpBearerAuth'],
        ...(config.apiBaseUrl ? { endpoint: config.apiBaseUrl } : {}),
        maxAttempts: 1,
        requestHandler: { requestTimeout: timeoutMs },
    });
    const handler = client.config.requestHandler;
    const handle = handler.handle.bind(handler);
    handler.handle = async (request, options) => {
        const result = await handle(request, options);
        const body = result.response.body as AsyncIterable<Uint8Array>;
        if (body?.[Symbol.asyncIterator]) {
            result.response.body = Readable.from(
                (async function* () {
                    let bytes = 0;
                    for await (const chunk of body) {
                        bytes += chunk.byteLength;
                        if (bytes > BEDROCK_MAX_RESPONSE_BYTES) {
                            throw new UpstreamResponseError(
                                'Bedrock response exceeded the size limit',
                                502,
                                'bedrock',
                            );
                        }
                        yield chunk;
                    }
                })(),
            );
        }
        return result;
    };
    return client;
};

const STREAM_EXCEPTION_STATUS: Record<string, number> = {
    ThrottlingException: 429,
    ValidationException: 400,
    ModelTimeoutException: 408,
    ServiceUnavailableException: 503,
};

export function rethrowBedrockError(error: unknown): never {
    const sdkError = error as {
        $metadata?: { httpStatusCode?: number };
        $fault?: string;
        name?: string;
    };
    const status = sdkError?.$metadata?.httpStatusCode;
    if (status && status >= 400) {
        throw new UpstreamResponseError(
            'Bedrock request failed',
            status,
            'bedrock',
            sdkError.name,
        );
    }
    // An exception inside an event stream, or a frame the SDK can't decode,
    // arrives on a 200 response, so its status comes from its type.
    const name = typeof sdkError?.name === 'string' ? sdkError.name : '';
    if (status || sdkError?.$fault || name.endsWith('Exception')) {
        throw new UpstreamResponseError(
            'Bedrock stream failed',
            STREAM_EXCEPTION_STATUS[name] ?? 502,
            'bedrock',
            name || undefined,
        );
    }
    throw error;
}
