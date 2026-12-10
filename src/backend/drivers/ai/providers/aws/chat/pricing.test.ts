import { describe, expect, it } from 'vitest';
import prices from './fixtures/eu-north-1.json';
import { parseBedrockPriceList } from './pricing.js';

describe('Bedrock regional prices', () => {
    it('uses standard regional rates instead of batch, cached or priority rates', () => {
        const models = parseBedrockPriceList(prices, 'eu-north-1');
        expect(models).toHaveLength(3);
        expect(models[0].costs).toEqual({
            tokens: 1_000_000,
            prompt_tokens: 3.8,
            completion_tokens: 15.2,
        });
    });
    it('omits models without a complete rate pair in the requested region', () => {
        expect(parseBedrockPriceList(prices, 'us-east-1')).toEqual([]);
        const missing = structuredClone(prices);
        const sku = Object.keys(missing.products).find(
            (key) =>
                missing.products[key].attributes.model === 'Nova Micro' &&
                missing.products[key].attributes.inferenceType ===
                    'Output tokens' &&
                missing.products[key].attributes.feature ===
                    'On-demand Inference',
        )!;
        delete missing.products[sku];
        expect(
            parseBedrockPriceList(missing, 'eu-north-1').find((m) =>
                m.id.includes('micro'),
            ),
        ).toBeUndefined();
    });
});
