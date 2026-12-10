import { describe, expect, it } from 'vitest';
import { optionalEnv, skipUnlessEnv } from '../../../../../testEnv.js';
import {
    INTEGRATION_TEST_TIMEOUT_MS,
    makeMeteringStub,
    withTestActor,
} from '../../../shared/integrationTestUtil.js';
import { BedrockImageProvider } from './BedrockImageProvider.js';

const ENV_VAR = 'PUTER_TEST_AI_BEDROCK_IMAGE_API_KEY';
describe.skipIf(skipUnlessEnv(ENV_VAR))('Bedrock image (integration)', () => {
    it(
        'generates one image using Stable Image Core',
        { timeout: INTEGRATION_TEST_TIMEOUT_MS },
        async () => {
            const provider = new BedrockImageProvider(
                { apiKey: optionalEnv(ENV_VAR)!, region: 'us-west-2' },
                makeMeteringStub(),
            );
            const result = await withTestActor(() =>
                provider.generate({
                    prompt: 'A red cube on a white background',
                    seed: 7,
                }),
            );
            expect(result).toMatch(/^data:image\/png;base64,/);
            expect(
                Buffer.from(result.split(',')[1], 'base64').length,
            ).toBeGreaterThan(100);
        },
    );
});
