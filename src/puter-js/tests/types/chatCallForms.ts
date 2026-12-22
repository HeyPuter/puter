import type {
    ChatMessage,
    ChatOptions,
    ChatResponse,
    ChatResponseChunk,
    ChatResponseStream,
    Puter,
    StreamingChatOptions,
} from '../../index.js';

type Equals<A, B> =
    (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
        ? true
        : false;
const resolves =
    <Expected>() =>
    <Actual>(
        _: Promise<Actual> &
            (Equals<Actual, Expected> extends true ? unknown : never),
    ): void => {};

const reply = resolves<ChatResponse>();
const stream = resolves<ChatResponseStream>();
const either = resolves<ChatResponse | ChatResponseStream>();

export const asByteStream = (response: ChatResponseStream): ReadableStream<Uint8Array> =>
    new ReadableStream(response);

export const cancelStream = (response: ChatResponseStream): void =>
    resolves<IteratorResult<ChatResponseChunk, void>>()(response.cancel());

export const callForms = (
    puter: Puter,
    flag: boolean,
    file: File,
    options: ChatOptions,
    streaming: StreamingChatOptions,
): void => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'Hi' }];
    const image = 'https://example.com/cat.png';

    reply(puter.ai.chat('Hi'));
    reply(puter.ai.chat('Hi', true));
    reply(puter.ai.chat('Hi', { model: 'gpt-6-luna' }));
    reply(puter.ai.chat('Hi', { stream: false }));
    stream(puter.ai.chat('Hi', { stream: true }));
    either(puter.ai.chat('Hi', { stream: flag }));
    stream(puter.ai.chat('Hi', { stream: true }, true));
    reply(puter.ai.chat('Hi', options));
    stream(puter.ai.chat('Hi', streaming));

    reply(puter.ai.chat('Hi', true, { model: 'gpt-6-luna' }));
    stream(puter.ai.chat('Hi', true, { stream: true }));
    reply(puter.ai.chat('Hi', false, { stream: false }));

    reply(puter.ai.chat('Hi', image));
    reply(puter.ai.chat('Hi', file, true));
    stream(puter.ai.chat('Hi', file, { stream: true }));
    reply(puter.ai.chat('Hi', image, true, { model: 'gpt-6-luna' }));
    stream(puter.ai.chat('Hi', [image, image], { stream: true }, true));
    stream(puter.ai.chat('Hi', [image, image], true, { stream: true }));
    either(puter.ai.chat('Hi', [image], { stream: flag }));

    reply(puter.ai.chat(messages));
    reply(puter.ai.chat(messages, true));
    stream(puter.ai.chat(messages, { stream: true }));
    reply(puter.ai.chat(messages, true, { model: 'gpt-6-luna' }));
    stream(puter.ai.chat(messages, true, { stream: true }));

    // @ts-expect-error Not a chat option.
    void puter.ai.chat('Hi', { modle: 'gpt-6-luna' });
    // @ts-expect-error `stream` is a boolean.
    void puter.ai.chat('Hi', { stream: 'yes' });
    // @ts-expect-error Media is only read as the second argument.
    void puter.ai.chat('Hi', true, image);
    // @ts-expect-error A message list takes no separate media.
    void puter.ai.chat(messages, image);
};
