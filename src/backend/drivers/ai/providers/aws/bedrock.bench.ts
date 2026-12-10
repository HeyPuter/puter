import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { describe, vi } from 'vitest';
import { useBenchEnv } from '../../../../benchUtil.js';
import type { IConfig } from '../../../../types.js';
import prices from './chat/fixtures/eu-north-1.json';

const fetch = globalThis.fetch;
globalThis.fetch = (input, init) =>
    String(input).startsWith('https://pricing.us-east-1.amazonaws.com/')
        ? Promise.resolve(Response.json(prices))
        : fetch(input, init);

const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
vi.spyOn(BedrockRuntimeClient.prototype, 'send').mockImplementation(
    async (command) => {
        if (command.constructor.name === 'InvokeModelCommand')
            return {
                body: Buffer.from(
                    JSON.stringify({
                        images: ['iVBORw0KGgo='],
                        finish_reasons: [null],
                    }),
                ),
            };
        if (command.constructor.name === 'ConverseStreamCommand')
            return {
                stream: (async function* () {
                    yield {
                        contentBlockDelta: {
                            contentBlockIndex: 0,
                            delta: { text: 'done' },
                        },
                    };
                    yield { messageStop: { stopReason: 'end_turn' } };
                    yield { metadata: { usage } };
                })(),
            };
        return {
            output: {
                message: { role: 'assistant', content: [{ text: 'done' }] },
            },
            stopReason: 'end_turn',
            usage,
        };
    },
);

describe('Bedrock', () => {
    const env = useBenchEnv({
        config: {
            providers: {
                bedrock: { apiKey: 'bench', region: 'eu-north-1' },
                'bedrock-image-generation': {
                    apiKey: 'bench',
                    region: 'us-west-2',
                },
            },
            meteringEnforcement: { subscriptions: false },
        } as IConfig,
        seed: async (env) => {
            const user = await env.server.stores.user.getByUsername(
                env.users.user.username,
            );
            await env.server.services.metering.updateAddonCredit(
                user!.uuid,
                1_000_000_000,
            );
            await chat(false);
            await image();
        },
    });
    const chat = (stream: boolean) =>
        env.request('/drivers/call', {
            json: {
                interface: 'puter-chat-completion',
                method: 'complete',
                args: {
                    model: 'bedrock:amazon.nova-micro-v1:0',
                    messages: [{ role: 'user', content: 'Hi' }],
                    max_tokens: 16,
                    stream,
                },
            },
        });
    const image = () =>
        env.request('/drivers/call', {
            json: {
                interface: 'puter-image-generation',
                method: 'generate',
                args: {
                    model: 'bedrock:stability.stable-image-core-v1:1',
                    prompt: 'A red cube',
                },
            },
        });
    env.scenario('complete chat', async () => {
        await chat(false);
    });
    env.scenario('stream chat', async () => {
        const response = await chat(true);
        const lines = (await response.text()).trim().split('\n');
        if (JSON.parse(lines.at(-1)!).type !== 'usage')
            throw new Error('Chat stream ended without usage');
    });
    env.scenario('generate one image', async () => {
        await image();
    });
});
