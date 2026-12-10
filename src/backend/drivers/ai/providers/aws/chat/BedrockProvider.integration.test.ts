import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { optionalEnv, skipUnlessEnv } from '../../../../../testEnv.js';
import { AIChatStream } from '../../../interfaces/chat/utils/Streaming.js';
import {
    INTEGRATION_TEST_TIMEOUT_MS,
    makeMeteringStub,
    withTestActor,
} from '../../../shared/integrationTestUtil.js';
import { BedrockProvider } from './BedrockProvider.js';
import { BEDROCK_DEFAULT_MODEL } from './models.js';

const ENV_VAR = 'PUTER_TEST_AI_BEDROCK_API_KEY';
describe.skipIf(skipUnlessEnv(ENV_VAR))('Bedrock chat (integration)', () => {
    it(
        'completes and streams a minimal Nova Micro prompt',
        { timeout: INTEGRATION_TEST_TIMEOUT_MS },
        async () => {
            const provider = new BedrockProvider(
                {
                    apiKey: optionalEnv(ENV_VAR)!,
                    region:
                        optionalEnv('PUTER_TEST_AI_BEDROCK_REGION') ??
                        'us-east-1',
                },
                makeMeteringStub(),
            );
            const request = {
                model: BEDROCK_DEFAULT_MODEL,
                messages: [{ role: 'user', content: 'Say hi in one word.' }],
                max_tokens: 16,
            };
            const result = await withTestActor(() =>
                provider.complete(request),
            );
            expect(result.message?.content).toBeTruthy();
            const streamed = await withTestActor(() =>
                provider.complete({ ...request, stream: true }),
            );
            const chunks: string[] = [];
            const sink = new Writable({
                write(chunk, _encoding, done) {
                    chunks.push(chunk.toString());
                    done();
                },
            });
            await streamed.init_chat_stream!({
                chatStream: new AIChatStream({ stream: sink }),
            });
            expect(chunks.join('')).toContain('text');
        },
    );
});
