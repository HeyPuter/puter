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

import {
    BedrockRuntimeClient,
    ConverseCommand,
    ConverseStreamCommand,
    type ContentBlock,
    type ConverseCommandInput,
    type ConverseStreamOutput,
    type Message,
    type TokenUsage,
    type ToolChoice,
} from '@aws-sdk/client-bedrock-runtime';
import type { ChatCompletionCreateParamsBase } from 'openai/resources/chat/completions';
import type { DocumentType } from '@smithy/types';
import { HttpError } from '../../../../../core/http/HttpError.js';
import { malformedUpstreamResponse } from '../../../../util/upstreamErrors.js';
import { parseDataUri } from '../../../interfaces/chat/utils/mediaParts.js';
import { SDK_TIMEOUT_MS } from '../../../interfaces/chat/utils/sdkClient.js';
import { sendWithDeadline } from '../sendWithDeadline.js';
import { rethrowBedrockError } from '../bedrockClient.js';
import { catalogTokenCount } from '../../../shared/catalogPrice.js';

const badRequest = (message: string) =>
    new HttpError(400, message, { legacyCode: 'bad_request' });

const finishReason = (reason?: string) => {
    if (reason === 'tool_use') return 'tool_calls';
    if (reason === 'max_tokens') return 'length';
    if (reason === 'guardrail_intervened' || reason === 'content_filtered')
        return 'content_filter';
    return 'stop';
};

const usage = (value?: TokenUsage) => {
    if (
        !value ||
        catalogTokenCount(value.inputTokens) === undefined ||
        catalogTokenCount(value.outputTokens) === undefined
    )
        return undefined;
    return {
        prompt_tokens:
            (value.inputTokens ?? 0) +
            (value.cacheReadInputTokens ?? 0) +
            (value.cacheWriteInputTokens ?? 0),
        completion_tokens: value.outputTokens ?? 0,
        total_tokens: value.totalTokens ?? 0,
    };
};

// A tool result given as text parts is sent as their text, not as JSON.
const toolResultText = (content: unknown): string => {
    if (typeof content === 'string') return content;
    if (
        Array.isArray(content) &&
        content.every(
            (part) => part?.type === 'text' && typeof part.text === 'string',
        )
    )
        return content.map((part) => part.text).join('');
    return JSON.stringify(content);
};

function request(params: ChatCompletionCreateParamsBase): ConverseCommandInput {
    const system: NonNullable<ConverseCommandInput['system']> = [];
    const messages: Message[] = [];
    let imageCount = 0;
    for (const message of params.messages) {
        if (message.role === 'function')
            throw badRequest(
                'Bedrock requires tool messages with a tool_call_id',
            );
        const content: ContentBlock[] = [];
        if (message.role === 'tool') {
            content.push({
                toolResult: {
                    toolUseId: message.tool_call_id,
                    content: [{ text: toolResultText(message.content) }],
                },
            });
        } else {
            const parts =
                typeof message.content === 'string'
                    ? [{ type: 'text' as const, text: message.content }]
                    : (message.content ?? []);
            if (!Array.isArray(parts))
                throw badRequest(
                    'Message content must be a string or an array of parts',
                );
            for (const part of parts) {
                if (!part || typeof part !== 'object')
                    throw badRequest('Message content parts must be objects');
                if (part.type === 'text') {
                    if (
                        message.role === 'system' ||
                        message.role === 'developer'
                    )
                        system.push({ text: part.text });
                    else if (part.text) content.push({ text: part.text });
                } else if (part.type === 'image_url') {
                    const url = part.image_url?.url;
                    const data =
                        typeof url === 'string' ? parseDataUri(url) : null;
                    const format = data?.mimeType.replace('image/', '');
                    if (
                        !data?.base64 ||
                        !['png', 'jpeg', 'gif', 'webp'].includes(format!)
                    ) {
                        throw badRequest(
                            'Bedrock images must be PNG, JPEG, GIF, or WebP data URLs',
                        );
                    }
                    const bytes = Buffer.from(data.data, 'base64');
                    if (++imageCount > 20 || bytes.length > 3_932_160)
                        throw badRequest(
                            'Bedrock accepts up to 20 images, each at most 3.75 MiB',
                        );
                    content.push({
                        image: {
                            format: format as 'png' | 'jpeg' | 'gif' | 'webp',
                            source: { bytes },
                        },
                    });
                } else {
                    throw badRequest(
                        'This content type is not supported by Bedrock chat',
                    );
                }
            }
            if (message.role === 'assistant') {
                const calls = message.tool_calls ?? [];
                if (!Array.isArray(calls))
                    throw badRequest('tool_calls must be an array');
                for (const call of calls) {
                    if (call?.type !== 'function')
                        throw badRequest('Bedrock supports function tools');
                    let input;
                    try {
                        input = JSON.parse(call.function.arguments);
                    } catch {
                        throw badRequest('Tool arguments must be valid JSON');
                    }
                    content.push({
                        toolUse: {
                            toolUseId: call.id,
                            name: call.function.name,
                            input,
                        },
                    });
                }
            }
        }
        if (!content.length) continue;
        const role = message.role === 'assistant' ? 'assistant' : 'user';
        const last = messages.at(-1);
        // Parallel tool results must share a single user turn in Converse.
        if (last?.role === role) last.content!.push(...content);
        else messages.push({ role, content });
    }
    const tools = params.tool_choice === 'none' ? [] : (params.tools ?? []);
    let toolChoice: ToolChoice | undefined;
    if (params.tool_choice === 'auto') toolChoice = { auto: {} };
    else if (params.tool_choice === 'required') toolChoice = { any: {} };
    else if (
        typeof params.tool_choice === 'object' &&
        params.tool_choice.type === 'function'
    ) {
        toolChoice = { tool: { name: params.tool_choice.function.name } };
    }
    return {
        modelId: params.model,
        messages,
        ...(system.length ? { system } : {}),
        inferenceConfig: {
            maxTokens: params.max_tokens ?? undefined,
            temperature: params.temperature ?? undefined,
            topP: params.top_p ?? undefined,
            ...(params.stop
                ? {
                      stopSequences:
                          typeof params.stop === 'string'
                              ? [params.stop]
                              : params.stop,
                  }
                : {}),
        },
        ...(tools.length
            ? {
                  toolConfig: {
                      tools: tools.map((tool) => {
                          if (tool.type !== 'function')
                              throw badRequest(
                                  'Bedrock supports function tools',
                              );
                          return {
                              toolSpec: {
                                  name: tool.function.name,
                                  description: tool.function.description,
                                  inputSchema: {
                                      json: (tool.function.parameters ?? {
                                          type: 'object',
                                          properties: {},
                                      }) as DocumentType,
                                  },
                              },
                          };
                      }),
                      ...(toolChoice ? { toolChoice } : {}),
                  },
              }
            : {}),
    };
}

async function* streamChunks(events: AsyncIterable<ConverseStreamOutput>) {
    let stopped = false;
    let metered = false;
    try {
        for await (const event of events) {
            if (event.contentBlockStart?.start?.toolUse) {
                const call = event.contentBlockStart.start.toolUse;
                yield {
                    choices: [
                        {
                            index: 0,
                            delta: {
                                tool_calls: [
                                    {
                                        index: event.contentBlockStart
                                            .contentBlockIndex,
                                        id: call.toolUseId,
                                        type: 'function',
                                        function: {
                                            name: call.name,
                                            arguments: '',
                                        },
                                    },
                                ],
                            },
                        },
                    ],
                };
            }
            if (event.contentBlockDelta) {
                const { delta, contentBlockIndex } = event.contentBlockDelta;
                if (delta?.text !== undefined)
                    yield {
                        choices: [{ index: 0, delta: { content: delta.text } }],
                    };
                if (delta?.reasoningContent?.text !== undefined)
                    yield {
                        choices: [
                            {
                                index: 0,
                                delta: {
                                    reasoning: delta.reasoningContent.text,
                                },
                            },
                        ],
                    };
                if (delta?.toolUse)
                    yield {
                        choices: [
                            {
                                index: 0,
                                delta: {
                                    tool_calls: [
                                        {
                                            index: contentBlockIndex,
                                            function: {
                                                arguments: delta.toolUse.input,
                                            },
                                        },
                                    ],
                                },
                            },
                        ],
                    };
            }
            if (event.messageStop) {
                stopped = true;
                yield {
                    choices: [
                        {
                            index: 0,
                            delta: {},
                            finish_reason: finishReason(
                                event.messageStop.stopReason,
                            ),
                        },
                    ],
                };
            }
            if (event.metadata?.usage) {
                if (!usage(event.metadata.usage))
                    throw malformedUpstreamResponse('bedrock', 'Bedrock');
                metered = true;
                yield {
                    choices: [] as never[],
                    usage: usage(event.metadata.usage),
                };
            }
        }
        if (!stopped || !metered)
            throw malformedUpstreamResponse('bedrock', 'Bedrock');
    } catch (error) {
        rethrowBedrockError(error);
    }
}

export async function converseCompletion(
    client: BedrockRuntimeClient,
    params: ChatCompletionCreateParamsBase,
    signal?: AbortSignal,
): Promise<unknown> {
    const input = request(params);
    try {
        if (params.stream) {
            const response = await sendWithDeadline(
                SDK_TIMEOUT_MS,
                (deadline) =>
                    client.send(new ConverseStreamCommand(input), {
                        abortSignal: signal
                            ? AbortSignal.any([signal, deadline])
                            : deadline,
                    }),
            );
            if (!response.stream)
                throw malformedUpstreamResponse('bedrock', 'Bedrock');
            return streamChunks(response.stream);
        }
        const response = await sendWithDeadline(SDK_TIMEOUT_MS, (deadline) =>
            client.send(new ConverseCommand(input), {
                abortSignal: signal
                    ? AbortSignal.any([signal, deadline])
                    : deadline,
            }),
        );
        const blocks = response?.output?.message?.content;
        if (
            !Array.isArray(blocks) ||
            blocks.some((block) => !block || typeof block !== 'object') ||
            !usage(response?.usage) ||
            !response?.stopReason
        )
            throw malformedUpstreamResponse('bedrock', 'Bedrock');
        const toolCalls = blocks.flatMap((block) =>
            block.toolUse
                ? [
                      {
                          id: block.toolUse.toolUseId,
                          type: 'function',
                          function: {
                              name: block.toolUse.name,
                              arguments: JSON.stringify(block.toolUse.input),
                          },
                      },
                  ]
                : [],
        );
        return {
            choices: [
                {
                    index: 0,
                    message: {
                        role: 'assistant',
                        content:
                            blocks.map((block) => block.text ?? '').join('') ||
                            null,
                        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
                        ...(blocks.some(
                            (block) => block.reasoningContent?.reasoningText,
                        )
                            ? {
                                  reasoning: blocks
                                      .map(
                                          (block) =>
                                              block.reasoningContent
                                                  ?.reasoningText?.text ?? '',
                                      )
                                      .join(''),
                              }
                            : {}),
                    },
                    finish_reason: finishReason(response.stopReason),
                },
            ],
            usage: usage(response.usage),
        };
    } catch (error) {
        rethrowBedrockError(error);
    }
}
