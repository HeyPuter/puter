import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI } from './index.js';

/**
 * Pins the exact `/drivers/call` wire payload every `puter.ai.*` call style
 * produces, by faking the network boundary (XMLHttpRequest / fetch). Every
 * documented and legacy argument shape is covered so the module can be
 * restructured without changing what apps observe on the wire.
 */

class FakeXHR {
    // Set per test: (parsedRequestBody) => driver-layer response object.
    static respondWith = null;
    // Set per test to simulate a non-2xx response.
    static statusOverride = null;
    // Set per test: the chunks of a streamed (NDJSON) response.
    static streamChunks = null;
    static requests = [];

    _listeners = {};
    responseType = '';
    status = 200;

    open (method, url) {
        this.method = method;
        this.url = url;
    }

    setRequestHeader (name, value) {
        (this.requestHeaders ??= {})[name] = value;
    }

    addEventListener (type, fn) {
        (this._listeners[type] ??= []).push(fn);
    }

    getResponseHeader (name) {
        return this._responseHeaders?.[name.toLowerCase()] ?? null;
    }

    send (body) {
        FakeXHR.requests.push(this);
        this.requestBody = body;
        this.status = FakeXHR.statusOverride ?? 200;
        const respObj = FakeXHR.respondWith
            ? FakeXHR.respondWith(body === null ? null : JSON.parse(body))
            : { success: true, result: {} };
        queueMicrotask(() => {
            const text = JSON.stringify(respObj);
            if ( FakeXHR.streamChunks ) {
                const emit = (state, ...types) => {
                    this.readyState = state;
                    this.onreadystatechange?.();
                    for ( const type of ['readystatechange', ...types] ) {
                        for ( const fn of this._listeners[type] ?? [] ) fn.call(this, { target: this });
                    }
                };
                this._responseHeaders = { 'content-type': 'application/x-ndjson' };
                emit(2);
                this.responseText = FakeXHR.streamChunks.map((chunk) => `${JSON.stringify(chunk)}\n`).join('');
                this.onprogress?.();
                emit(3, 'progress');
                emit(4, 'load');
                return;
            }
            if ( this.responseType === 'blob' ) {
                this.response = new Blob([text], { type: 'application/json' });
                this._responseHeaders = { 'content-type': 'application/json' };
            } else {
                this.responseText = text;
            }
            for ( const fn of this._listeners.load ?? [] ) {
                fn.call(this, { target: this });
            }
        });
    }
}

const lastBody = () => JSON.parse(FakeXHR.requests.at(-1).requestBody);

const makeFakePuter = () => ({
    authToken: 'test-token',
    APIOrigin: 'https://api.test',
    appID: 'app-test',
    env: 'nodejs',
    drivers: {
        call: async () => ({ result: [] }),
    },
});

// Minimal FileReader for node: only what blobToDataUri uses.
class FakeFileReader {
    readAsDataURL (blob) {
        blob.arrayBuffer().then((buf) => {
            this.result = `data:${blob.type};base64,${Buffer.from(buf).toString('base64')}`;
            this.onload?.({ target: this });
            this.onloadend?.();
        });
    }
}

const origXHR = globalThis.XMLHttpRequest;
const origPuter = globalThis.puter;
const origAudio = globalThis.Audio;
const origFetch = globalThis.fetch;
const origFileReader = globalThis.FileReader;

let ai;
let fakePuter;

beforeEach(() => {
    FakeXHR.requests = [];
    FakeXHR.respondWith = null;
    FakeXHR.statusOverride = null;
    FakeXHR.streamChunks = null;
    globalThis.XMLHttpRequest = FakeXHR;
    globalThis.Audio = class {
        constructor (src) {
            this.src = src;
        }
    };
    globalThis.FileReader = FakeFileReader;
    fakePuter = makeFakePuter();
    globalThis.puter = fakePuter;
    ai = new AI(fakePuter);
});

afterEach(() => {
    globalThis.XMLHttpRequest = origXHR;
    globalThis.puter = origPuter;
    globalThis.Audio = origAudio;
    globalThis.fetch = origFetch;
    globalThis.FileReader = origFileReader;
});

describe('ai.chat driver payloads', () => {
    it.each(['fast', 'standard'])('forwards Claude speed %s to the driver', async (speed) => {
        await ai.chat('hello', { model: 'claude-opus-4-8', speed });
        expect(lastBody().args.speed).toBe(speed);
    });

    it.each([false, true])('forwards refusalFallback %s to the driver', async (refusalFallback) => {
        await ai.chat('hello', { model: 'claude-opus-5-5', refusalFallback });
        expect(lastBody().args.refusalFallback).toBe(refusalFallback);
    });

    it('leaves refusalFallback out of the request when it is not set', async () => {
        await ai.chat('hello', { model: 'claude-opus-5-5', fallback: false });
        expect(lastBody().args).not.toHaveProperty('refusalFallback');
        expect(lastBody().args.fallback).toBe(false);
    });

    describe('a conversation whose model declined a turn', () => {
        const model = 'claude-opus-5-5';
        const firstTurn = [{ role: 'user', content: 'build the app' }];
        const nextTurn = [
            ...firstTurn,
            { role: 'assistant', content: 'done' },
            { role: 'user', content: 'now add a button' },
        ];
        const answeredBy = (fallbackModel) => () => ({
            success: true,
            result: { message: { content: 'done' }, usageDetails: { fallbackModel } },
        });
        const fallBack = async (fallbackModel = 'claude-opus-4-8') => {
            FakeXHR.respondWith = answeredBy(fallbackModel);
            await ai.chat(firstTurn, { model });
            FakeXHR.respondWith = null;
        };

        it('runs its later turns on the model that answered', async () => {
            await fallBack();
            expect(lastBody().args).not.toHaveProperty('refusalFallbackModel');

            await ai.chat(nextTurn, { model });
            expect(lastBody().args.model).toBe(model);
            expect(lastBody().args.refusalFallbackModel).toBe('claude-opus-4-8');
        });

        it('learns the model from a streamed turn', async () => {
            FakeXHR.streamChunks = [
                { type: 'refusal_fallback', from: { model }, to: { model: 'claude-opus-5' } },
                { type: 'text', text: 'done' },
            ];
            const chunks = [];
            for await ( const chunk of await ai.chat(firstTurn, { model, stream: true }) ) chunks.push(chunk);
            expect(chunks).toHaveLength(2);
            FakeXHR.streamChunks = null;

            await ai.chat(nextTurn, { model });
            expect(lastBody().args.refusalFallbackModel).toBe('claude-opus-5');
        });

        it('follows the conversation to the model that answered last', async () => {
            await fallBack('claude-opus-5');
            FakeXHR.respondWith = answeredBy('claude-opus-4-8');
            await ai.chat(nextTurn, { model });
            FakeXHR.respondWith = null;

            await ai.chat([...nextTurn, { role: 'assistant', content: 'ok' }], { model });
            expect(lastBody().args.refusalFallbackModel).toBe('claude-opus-4-8');
        });

        it('still matches after a cache marker moved off an earlier message', async () => {
            FakeXHR.respondWith = answeredBy('claude-opus-4-8');
            await ai.chat([{ ...firstTurn[0], cache_control: { type: 'ephemeral' } }], { model });
            FakeXHR.respondWith = null;

            await ai.chat(nextTurn, { model });
            expect(lastBody().args.refusalFallbackModel).toBe('claude-opus-4-8');
        });

        it.each([
            ['another conversation', [{ role: 'user', content: 'build another app' }], { model }],
            ['another model', nextTurn, { model: 'claude-sonnet-5-5' }],
            ['a call that turned the fallback off', nextTurn, { model, refusalFallback: false }],
        ])('leaves %s alone', async (_name, messages, options) => {
            await fallBack();
            await ai.chat(messages, options);
            expect(lastBody().args).not.toHaveProperty('refusalFallbackModel');
        });

        it('remembers nothing from a call that turned the fallback off', async () => {
            FakeXHR.respondWith = answeredBy('claude-opus-4-8');
            await ai.chat(firstTurn, { model, refusalFallback: false });
            FakeXHR.respondWith = null;

            await ai.chat(nextTurn, { model });
            expect(lastBody().args).not.toHaveProperty('refusalFallbackModel');
        });
    });

    it('preserves serviceSpeed precedence alongside the native speed option', async () => {
        await ai.chat('hello', { speed: 'fast', serviceSpeed: 'standard' });
        expect(lastBody().args).toMatchObject({ speed: 'fast', serviceSpeed: 'standard' });
    });

    it('chat(prompt) wraps the prompt in a single message', async () => {
        await ai.chat('hello');
        const body = lastBody();
        expect(body).toMatchObject({
            interface: 'puter-chat-completion',
            driver: 'ai-chat',
            method: 'complete',
            test_mode: false,
            auth_token: 'test-token',
        });
        expect(body.args).toEqual({ messages: [{ content: 'hello' }] });
    });

    // The flag rides both slots: the top-level field is the historical wire
    // shape, `args.test_mode` is what the drivers actually read.
    it('chat(prompt, testMode) sets test_mode', async () => {
        await ai.chat('hello', true);
        expect(lastBody().test_mode).toBe(true);
        expect(lastBody().args).toEqual({
            messages: [{ content: 'hello' }],
            test_mode: true,
        });
    });

    it('chat(prompt, options, testMode) sets test_mode', async () => {
        await ai.chat('hello', { model: 'fake' }, true);
        expect(lastBody().test_mode).toBe(true);
        expect(lastBody().args.test_mode).toBe(true);
        expect(lastBody().args.model).toBe('fake');
    });

    it('chat(prompt, options) forwards the known parameters', async () => {
        await ai.chat('hello', {
            model: 'model-1',
            temperature: 0.7,
            max_tokens: 42,
            stream: true,
            provider: 'openai',
            fallback: false,
            tools: [{ type: 'function' }],
            reasoning_effort: 'low',
            unknown_param: 'dropped',
        });
        expect(lastBody().args).toEqual({
            messages: [{ content: 'hello' }],
            model: 'model-1',
            temperature: 0.7,
            max_tokens: 42,
            stream: true,
            provider: 'openai',
            fallback: false,
            tools: [{ type: 'function' }],
            reasoning_effort: 'low',
        });
    });

    it('chat(prompt, options) forwards top_p and service_tier', async () => {
        await ai.chat('hello', {
            top_p: 0.9,
            service_tier: 'priority',
        });
        expect(lastBody().args).toEqual({
            messages: [{ content: 'hello' }],
            top_p: 0.9,
            service_tier: 'priority',
        });
    });

    it('chat(prompt, options) forwards the OpenAI prompt-cache options', async () => {
        await ai.chat('hello', {
            prompt_cache_key: 'ck',
            prompt_cache_retention: '24h',
            prompt_cache_options: { mode: 'explicit', ttl: '12h' },
        });
        expect(lastBody().args).toEqual({
            messages: [{ content: 'hello' }],
            prompt_cache_key: 'ck',
            prompt_cache_retention: '24h',
            prompt_cache_options: { mode: 'explicit', ttl: '12h' },
        });
    });

    it('chat(prompt, options) forwards temperature: 0 and max_tokens: 0', async () => {
        await ai.chat('hello', {
            temperature: 0,
            max_tokens: 0,
        });
        expect(lastBody().args).toEqual({
            messages: [{ content: 'hello' }],
            temperature: 0,
            max_tokens: 0,
        });
    });

    it('chat(prompt, imageURL) builds a vision request', async () => {
        await ai.chat('describe', 'https://example.com/cat.png');
        expect(lastBody().args).toEqual({
            vision: true,
            messages: [{
                content: [
                    'describe',
                    { image_url: { url: 'https://example.com/cat.png' } },
                ],
            }],
        });
    });

    it('chat(prompt, videoURL) builds a video_url block', async () => {
        await ai.chat('describe', 'https://example.com/cat.mp4');
        expect(lastBody().args.messages[0].content[1]).toEqual({
            video_url: { url: 'https://example.com/cat.mp4' },
        });
    });

    it('chat(prompt, [mediaURLs]) builds one block per URL', async () => {
        await ai.chat('describe', ['https://x.com/a.png', 'https://x.com/b.mp4']);
        expect(lastBody().args).toEqual({
            vision: true,
            messages: [{
                content: [
                    'describe',
                    { image_url: { url: 'https://x.com/a.png' } },
                    { video_url: { url: 'https://x.com/b.mp4' } },
                ],
            }],
        });
    });

    it('chat(messages, options) passes the array through', async () => {
        const messages = [
            { role: 'system', content: 'be brief' },
            { role: 'user', content: 'hi' },
        ];
        await ai.chat(messages, { model: 'model-2' });
        expect(lastBody().args).toEqual({ messages, model: 'model-2' });
    });

    it('chat maps the legacy driver option onto provider', async () => {
        await ai.chat('hello', { driver: 'openrouter' });
        expect(lastBody().args.provider).toBe('openrouter');
    });

    it('chat result stringifies to the message content', async () => {
        FakeXHR.respondWith = () => ({
            success: true,
            result: { message: { role: 'assistant', content: 'the answer' } },
        });
        const result = await ai.chat('question');
        expect(String(result)).toBe('the answer');
        expect(result.valueOf()).toBe('the answer');
    });

    // Response-format normalization: both the per-call option and the
    // SDK-wide `ai.normalize` are tri-state (unset defers, true/false
    // force). SDK-wide unset (the default) means the release-date policy —
    // nothing rides the wire; an explicit `true` or `false` is sent on
    // every call that does not set its own.
    it('chat(prompt, {normalize: true}) forwards normalize', async () => {
        await ai.chat('hello', { normalize: true });
        expect(lastBody().args.normalize).toBe(true);
    });

    it('chat(prompt, {normalize: false}) forwards normalize', async () => {
        await ai.chat('hello', { normalize: false });
        expect(lastBody().args.normalize).toBe(false);
    });

    it('ai.normalize is unset by default, which stays off the wire (the release-date policy)', async () => {
        expect(ai.normalize).toBeUndefined();
        await ai.chat('hello');
        expect('normalize' in lastBody().args).toBe(false);
    });

    it('ai.normalize = true force-normalizes calls that do not set it', async () => {
        ai.normalize = true;
        await ai.chat('hello');
        expect(lastBody().args.normalize).toBe(true);
    });

    it('a per-call normalize overrides ai.normalize in both directions', async () => {
        ai.normalize = true;
        await ai.chat('hello', { normalize: false });
        expect(lastBody().args.normalize).toBe(false);

        ai.normalize = false;
        await ai.chat('hello', { normalize: true });
        expect(lastBody().args.normalize).toBe(true);
    });

    it('clearing ai.normalize restores the release-date policy', async () => {
        ai.normalize = false;
        await ai.chat('hello');
        expect(lastBody().args.normalize).toBe(false);

        ai.normalize = undefined;
        await ai.chat('hello');
        expect('normalize' in lastBody().args).toBe(false);
    });
});

describe('ai.img2txt driver payloads', () => {
    it('img2txt(source) targets the unified ai-ocr driver', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: {} });
        await ai.img2txt('https://example.com/scan.png');
        const body = lastBody();
        expect(body).toMatchObject({
            interface: 'puter-ocr',
            driver: 'ai-ocr',
            method: 'recognize',
            test_mode: false,
        });
        expect(body.args).toEqual({ source: 'https://example.com/scan.png' });
    });

    it('img2txt forwards the provider for the driver to resolve', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: {} });
        await ai.img2txt({ source: 'https://example.com/scan.png', provider: 'mistral' });
        const body = lastBody();
        expect(body.driver).toBe('ai-ocr');
        expect(body.args).toEqual({
            source: 'https://example.com/scan.png',
            provider: 'mistral',
        });
    });

    it('img2txt(source, testMode) sets test_mode', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: {} });
        await ai.img2txt('https://example.com/scan.png', true);
        expect(lastBody().test_mode).toBe(true);
        expect(lastBody().args.test_mode).toBe(true);
    });

    it('img2txt converts a Blob source to a data URI', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: {} });
        await ai.img2txt(new Blob(['fake-image-bytes'], { type: 'image/png' }));
        expect(lastBody().args.source).toMatch(/^data:/);
    });

    it('img2txt flattens textract blocks into text', async () => {
        FakeXHR.respondWith = () => ({
            success: true,
            result: {
                blocks: [
                    { type: 'text/textract:LINE', text: 'line one' },
                    { type: 'image/somethingelse', text: 'skipped' },
                    { type: 'text/textract:LINE', text: 'line two' },
                ],
            },
        });
        const text = await ai.img2txt('https://example.com/scan.png');
        expect(text).toBe('line one\nline two\n');
    });

    it('img2txt resolves to the document annotation when one was requested', async () => {
        FakeXHR.respondWith = () => ({
            success: true,
            result: {
                blocks: [{ type: 'text/mistral:LINE', text: 'Total: 42' }],
                document_annotation: '{"total":"42"}',
            },
        });
        const annotation = await ai.img2txt('https://example.com/invoice.pdf', {
            model: 'mistral-ocr-latest',
            documentAnnotationFormat: { type: 'json_schema', json_schema: { name: 'invoice', schema: { type: 'object' } } },
        });
        expect(annotation).toBe('{"total":"42"}');
        // Without the option the same result still reads as text.
        const text = await ai.img2txt('https://example.com/invoice.pdf');
        expect(text).toBe('Total: 42\n');
    });

    it('img2txt rejects without a source', async () => {
        await expect(ai.img2txt({})).rejects.toMatchObject({ code: 'source_required' });
    });

    it('img2txt sizes data URIs by decoded bytes, not string length', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { text: 'ok' } });
        const prefix = 'data:image/png;base64,';
        // String length just over 10MB; base64 still decodes under the 10MB limit (~7.5MB).
        const targetLen = 10 * 1024 * 1024 + 4;
        let base64Len = targetLen - prefix.length;
        base64Len += (4 - (base64Len % 4)) % 4;
        const uri = prefix + 'A'.repeat(base64Len);
        expect(uri.length).toBeGreaterThan(10 * 1024 * 1024);
        await expect(ai.img2txt(uri)).resolves.toBe('ok');
    });

    it('img2txt rejects when decoded data-URI bytes exceed 10MB', async () => {
        const prefix = 'data:image/png;base64,';
        let base64Len = Math.ceil(((10 * 1024 * 1024) + 1) * 4 / 3);
        base64Len += (4 - (base64Len % 4)) % 4;
        const uri = prefix + 'A'.repeat(base64Len);
        await expect(ai.img2txt(uri)).rejects.toMatchObject({ code: 'input_too_large' });
    });

    it('img2txt accepts an inline document over 10MB for a Mistral model or provider', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { text: 'recognized' } });
        const uri = `data:application/pdf;base64,${'A'.repeat(14 * 1024 * 1024)}`;
        for (const options of [{ model: 'mistral-ocr-latest' }, { provider: 'mistral' }]) {
            await expect(ai.img2txt(uri, options)).resolves.toBe('recognized');
        }
    });

    it('img2txt rejects a Mistral inline source that would not fit the 50MB request body', async () => {
        let base64Len = Math.ceil(((36 * 1024 * 1024) + 1) * 4 / 3);
        base64Len += (4 - (base64Len % 4)) % 4;
        const uri = `data:application/pdf;base64,${'A'.repeat(base64Len)}`;
        await expect(ai.img2txt(uri, { model: 'mistral-ocr-latest' }))
            .rejects.toMatchObject({ code: 'input_too_large' });
    });

    it('img2txt keeps its string result when normalization is requested', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { text: 'recognized' } });
        ai.normalize = true;
        try {
            await expect(ai.img2txt('https://example.com/scan.png', { normalize: false }))
                .resolves.toBe('recognized');
        } finally {
            ai.normalize = undefined;
        }
    });
});

describe('ai.txt2speech driver payloads', () => {
    it('txt2speech(text) targets the unified ai-tts driver with no defaults of its own', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:audio/mpeg;base64,QUJD' });
        await ai.txt2speech('hello world');
        const body = lastBody();
        expect(body).toMatchObject({
            interface: 'puter-tts',
            driver: 'ai-tts',
            method: 'synthesize',
            test_mode: false,
        });
        // Provider, voice, engine and language defaults are the driver's job.
        expect(body.args).toEqual({ text: 'hello world' });
    });

    it('txt2speech supports legacy positional language/voice/engine', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:audio/mpeg;base64,QUJD' });
        await ai.txt2speech('bonjour', 'fr-FR', 'Celine', 'neural');
        expect(lastBody().args).toEqual({
            text: 'bonjour',
            language: 'fr-FR',
            voice: 'Celine',
            engine: 'neural',
        });
    });

    it('txt2speech forwards the provider verbatim', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:audio/mpeg;base64,QUJD' });
        await ai.txt2speech('hello', { provider: 'openai' });
        const body = lastBody();
        expect(body.driver).toBe('ai-tts');
        expect(body.args).toEqual({ text: 'hello', provider: 'openai' });
    });

    it('txt2speech forwards provider aliases untouched', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:audio/mpeg;base64,QUJD' });
        await ai.txt2speech('hello', { provider: '11labs' });
        const body = lastBody();
        expect(body.driver).toBe('ai-tts');
        expect(body.args).toEqual({ text: 'hello', provider: '11labs' });
    });

    it('txt2speech forwards the speechify provider without filling in defaults', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:audio/mpeg;base64,QUJD' });
        await ai.txt2speech('hello', { provider: 'speechify' });
        const body = lastBody();
        expect(body.driver).toBe('ai-tts');
        // voice/model/output_format defaults belong to the driver.
        expect(body.args).toEqual({ text: 'hello', provider: 'speechify' });
    });

    it('txt2speech forwards an engine that names a provider', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:audio/mpeg;base64,QUJD' });
        await ai.txt2speech('hello', { engine: 'gemini' });
        const body = lastBody();
        expect(body.driver).toBe('ai-tts');
        expect(body.args).toEqual({ text: 'hello', engine: 'gemini' });
    });

    it('txt2speech(text, testMode) sets test_mode', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:audio/mpeg;base64,QUJD' });
        await ai.txt2speech('hello', true);
        expect(lastBody().test_mode).toBe(true);
    });

    it('txt2speech resolves to an audio object exposing the URL', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:audio/mpeg;base64,QUJD' });
        const audio = await ai.txt2speech('hello');
        expect(audio.src).toBe('data:audio/mpeg;base64,QUJD');
        expect(audio.toString()).toBe('data:audio/mpeg;base64,QUJD');
    });

    it('txt2speech rejects when text is missing', async () => {
        await expect(ai.txt2speech()).rejects.toMatchObject({ code: 'text_required' });
    });

    it('txt2speech rejects text over the size limit', async () => {
        await expect(ai.txt2speech('a'.repeat(3001)))
            .rejects.toMatchObject({ code: 'input_too_large' });
    });

    it('txt2speech rejects an invalid second argument', async () => {
        await expect(ai.txt2speech('hello', 123))
            .rejects.toMatchObject({ code: 'invalid_arguments' });
    });

    it('txt2speech.listEngines sends no provider when none is named', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: [] });
        await ai.txt2speech.listEngines();
        const body = lastBody();
        expect(body).toMatchObject({
            interface: 'puter-tts',
            driver: 'ai-tts',
            method: 'list_engines',
        });
        expect(body.args).toEqual({});
    });

    it('txt2speech.listEngines(provider) forwards the string form as provider', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: [] });
        await ai.txt2speech.listEngines('openai');
        const body = lastBody();
        expect(body.driver).toBe('ai-tts');
        expect(body.args).toEqual({ provider: 'openai' });
    });

    it('txt2speech.listVoices(engine) forwards the string form as engine', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: [] });
        await ai.txt2speech.listVoices('neural');
        const body = lastBody();
        expect(body).toMatchObject({ driver: 'ai-tts', method: 'list_voices' });
        expect(body.args).toEqual({ engine: 'neural' });
    });
});

describe('ai.speech2txt driver payloads', () => {
    it('speech2txt(dataURI) transcribes via openai by default', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { text: 'hi' } });
        await ai.speech2txt('data:audio/mpeg;base64,QUJD');
        const body = lastBody();
        expect(body).toMatchObject({
            interface: 'puter-speech2txt',
            driver: 'ai-speech2txt',
            method: 'transcribe',
            test_mode: false,
        });
        expect(body.args).toEqual({ file: 'data:audio/mpeg;base64,QUJD' });
    });

    it('speech2txt maps audio onto file and honors translate + provider', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { text: 'hi' } });
        await ai.speech2txt({
            audio: 'data:audio/mpeg;base64,QUJD',
            translate: true,
            provider: 'xai',
        });
        const body = lastBody();
        expect(body.driver).toBe('ai-speech2txt');
        expect(body.method).toBe('translate');
        expect(body.args).toEqual({
            file: 'data:audio/mpeg;base64,QUJD',
            provider: 'xai',
        });
    });

    it('speech2txt still sends options the backend accepts but ignores', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { text: 'hi' } });
        const legacy = {
            timestamp_granularities: ['word'],
            chunking_strategy: 'auto',
            known_speaker_names: ['agent'],
        };
        await ai.speech2txt({ file: 'data:audio/mpeg;base64,QUJD', ...legacy });
        expect(lastBody().args).toEqual({
            file: 'data:audio/mpeg;base64,QUJD',
            ...legacy,
        });
    });

    it('speech2txt forwards gemini word timestamp and diarization options', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { text: 'hi' } });
        await ai.speech2txt('data:audio/wav;base64,QUJD', {
            provider: 'gemini',
            language: 'en',
            timestamp_granularities: ['word'],
            diarize: true,
        });
        const body = lastBody();
        expect(body.driver).toBe('ai-speech2txt');
        expect(body.method).toBe('transcribe');
        expect(body.args).toEqual({
            file: 'data:audio/wav;base64,QUJD',
            provider: 'gemini',
            language: 'en',
            timestamp_granularities: ['word'],
            diarize: true,
        });
    });

    it('speech2txt returns bare text for response_format text', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { text: 'transcribed' } });
        const out = await ai.speech2txt({
            file: 'data:audio/mpeg;base64,QUJD',
            response_format: 'text',
        });
        expect(out).toBe('transcribed');
    });

    it('speech2txt rejects without arguments', async () => {
        await expect(ai.speech2txt()).rejects.toMatchObject({ code: 'arguments_required' });
    });
});

describe('ai.speech2speech driver payloads', () => {
    it('speech2speech normalizes camelCase options into snake_case', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:audio/mpeg;base64,QUJD' });
        await ai.speech2speech({
            audio: 'data:audio/mpeg;base64,QUJD',
            voiceId: 'voice-1',
            outputFormat: 'mp3_44100_128',
            removeBackgroundNoise: true,
        });
        const body = lastBody();
        expect(body).toMatchObject({
            interface: 'puter-speech2speech',
            driver: 'ai-speech2speech',
            method: 'convert',
            test_mode: false,
        });
        expect(body.args).toEqual({
            audio: 'data:audio/mpeg;base64,QUJD',
            voice: 'voice-1',
            output_format: 'mp3_44100_128',
            remove_background_noise: true,
        });
    });

    it('speech2speech resolves to an audio object exposing the URL', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:audio/mpeg;base64,QUJD' });
        const audio = await ai.speech2speech({ audio: 'data:audio/mpeg;base64,QUJD' });
        expect(audio.src).toBe('data:audio/mpeg;base64,QUJD');
        expect(audio.toString()).toBe('data:audio/mpeg;base64,QUJD');
    });

    it('speech2speech rejects without audio', async () => {
        await expect(ai.speech2speech({ voiceId: 'voice-1' }))
            .rejects.toMatchObject({ code: 'audio_required' });
    });
});

describe('ai.txt2img driver payloads', () => {
    it('txt2img(prompt) targets the ai-image driver', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:image/png;base64,QUJD' });
        await ai.txt2img('a cat');
        const body = lastBody();
        expect(body).toMatchObject({
            interface: 'puter-image-generation',
            driver: 'ai-image',
            method: 'generate',
            test_mode: false,
        });
        expect(body.args).toEqual({ prompt: 'a cat' });
    });

    it('txt2img(prompt, testMode) sets test_mode', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:image/png;base64,QUJD' });
        await ai.txt2img('a cat', true);
        expect(lastBody().test_mode).toBe(true);
    });

    it('txt2img forwards friendly model aliases for the driver to expand', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:image/png;base64,QUJD' });
        await ai.txt2img({ prompt: 'a cat', model: 'nano-banana' });
        expect(lastBody().args.model).toBe('nano-banana');
    });

    it('txt2img honors an explicit driver hint', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:image/png;base64,QUJD' });
        await ai.txt2img({ prompt: 'a cat', driver: 'openai-image-generation' });
        const body = lastBody();
        expect(body.driver).toBe('openai-image-generation');
        expect(body.args).toEqual({ prompt: 'a cat', driver: 'openai-image-generation' });
    });

    it('txt2img resolves to an image object exposing the URL', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'data:image/png;base64,QUJD' });
        const img = await ai.txt2img('a cat');
        expect(img.src).toBe('data:image/png;base64,QUJD');
        expect(img.toString()).toBe('data:image/png;base64,QUJD');
    });

    it('txt2img rejects without a prompt', async () => {
        await expect(ai.txt2img({})).rejects.toMatchObject({ code: 'prompt_required' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('txt2img leaves normalize off the wire even when ai.normalize is set', async () => {
        // Image results already share one shape, so the chat-only switch is
        // not forwarded and cannot change what txt2img returns.
        FakeXHR.respondWith = () => ({ success: true, result: 'data:image/png;base64,QUJD' });
        ai.normalize = true;
        try {
            await ai.txt2img('a cat');
            expect('normalize' in lastBody().args).toBe(false);
        } finally {
            ai.normalize = undefined;
        }
    });
});

describe('ai.txt2vid driver payloads', () => {
    it('txt2vid(prompt) targets the ai-video driver', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'https://cdn.test/video.mp4' });
        await ai.txt2vid('a sunset');
        const body = lastBody();
        expect(body).toMatchObject({
            interface: 'puter-video-generation',
            driver: 'ai-video',
            method: 'generate',
            test_mode: false,
        });
        expect(body.args).toEqual({ prompt: 'a sunset' });
    });

    it('txt2vid maps duration onto seconds', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'https://cdn.test/video.mp4' });
        await ai.txt2vid({ prompt: 'a sunset', duration: 6 });
        expect(lastBody().args).toEqual({ prompt: 'a sunset', duration: 6, seconds: 6 });
    });

    it('txt2vid sends inputVideo as input_video', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'https://cdn.test/video.mp4' });
        await ai.txt2vid('make this dog a dinosaur', { inputVideo: '~/dog.mp4' });
        expect(lastBody().args).toEqual({ prompt: 'make this dog a dinosaur', input_video: '~/dog.mp4' });
    });

    it('txt2vid resolves to a video object exposing the URL', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'https://cdn.test/video.mp4' });
        const video = await ai.txt2vid('a sunset');
        expect(video.src).toBe('https://cdn.test/video.mp4');
        expect(video.toString()).toBe('https://cdn.test/video.mp4');
    });

    it('txt2vid rejects without a prompt', async () => {
        await expect(ai.txt2vid({})).rejects.toMatchObject({ code: 'prompt_required' });
    });
});

describe('ai media inputs staged through Puter files', () => {
    const MiB = 1024 * 1024;
    const bigDataUri = (type) =>
        `data:${type};base64,${Buffer.alloc(MiB + 1, 1).toString('base64')}`;

    /** Records the temporary files written and deleted through `puter.fs`. */
    const stageFs = () => {
        const fs = {
            written: [],
            write: vi.fn(async (path, blob) => {
                fs.written.push({ path, blob });
                const n = fs.written.length;
                return { path: `/user/AppData/app-test/.tmp/staged-${n}.tmp`, uid: `uid-${n}` };
            }),
            delete: vi.fn(async () => {}),
        };
        fakePuter.fs = fs;
        return fs;
    };

    beforeEach(() => {
        FakeXHR.respondWith = () => ({ success: true, result: 'https://cdn.test/out.mp4' });
    });

    it('txt2vid writes a Blob source video to a temporary file, sends its path, and deletes it after', async () => {
        const fs = stageFs();
        const clip = new Blob(['video bytes'], { type: 'video/mp4' });

        await ai.txt2vid('make this dog a dinosaur', { inputVideo: clip });

        expect(fs.write).toHaveBeenCalledOnce();
        const [path, blob, options] = fs.write.mock.calls[0];
        expect(path).toMatch(/^~\/AppData\/app-test\/\.tmp\/[0-9a-f-]{36}\.tmp$/);
        expect(blob).toBe(clip);
        expect(options).toEqual({ createMissingParents: true });
        expect(lastBody().args.input_video).toBe('/user/AppData/app-test/.tmp/staged-1.tmp');
        expect(fs.delete).toHaveBeenCalledWith(['uid-1']);
    });

    it('txt2vid stages a data URI over 1 MiB and sends small ones and URLs inline', async () => {
        const fs = stageFs();
        const small = `data:video/mp4;base64,${Buffer.from('small').toString('base64')}`;

        await ai.txt2vid('edit', { inputVideo: small, input_reference: 'https://example.com/a.png' });
        expect(fs.write).not.toHaveBeenCalled();
        expect(fs.delete).not.toHaveBeenCalled();
        expect(lastBody().args).toMatchObject({
            input_video: small,
            input_reference: 'https://example.com/a.png',
        });

        await ai.txt2vid('edit', { inputVideo: bigDataUri('video/mp4') });
        const [, blob] = fs.write.mock.calls[0];
        expect(blob.type).toBe('video/mp4');
        expect(blob.size).toBe(MiB + 1);
        expect(lastBody().args.input_video).toBe('/user/AppData/app-test/.tmp/staged-1.tmp');
    });

    it("txt2vid stages image inputs, keyframes and references included, without changing the caller's options", async () => {
        const fs = stageFs();
        const image = new Blob(['png'], { type: 'image/png' });
        const references = [image, 'https://example.com/b.png'];
        const frames = [{ input_image: image, frame: 'first' }];

        await ai.txt2vid('animate', {
            input_reference: image,
            last_frame: bigDataUri('image/png'),
            reference_images: references,
            frame_images: frames,
        });

        expect(fs.write).toHaveBeenCalledTimes(4);
        const args = lastBody().args;
        expect(args.input_reference).toMatch(/staged-\d\.tmp$/);
        expect(args.last_frame).toMatch(/staged-\d\.tmp$/);
        expect(args.reference_images[0]).toMatch(/staged-\d\.tmp$/);
        expect(args.reference_images[1]).toBe('https://example.com/b.png');
        expect(args.frame_images[0]).toEqual({ input_image: expect.stringMatching(/staged-\d\.tmp$/), frame: 'first' });
        expect(references[0]).toBe(image);
        expect(frames[0].input_image).toBe(image);
        expect(fs.delete).toHaveBeenCalledOnce();
        expect(fs.delete.mock.calls[0][0]).toHaveLength(4);
    });

    it('txt2vid deletes the temporary files when the call fails', async () => {
        const fs = stageFs();
        FakeXHR.statusOverride = 400;
        FakeXHR.respondWith = () => ({ message: 'bad', code: 'bad_request' });

        await expect(
            ai.txt2vid('edit', { inputVideo: new Blob(['v'], { type: 'video/mp4' }) }),
        ).rejects.toBeTruthy();
        expect(fs.delete).toHaveBeenCalledWith(['uid-1']);
    });

    it('txt2vid still settles when deleting a temporary file fails', async () => {
        const fs = stageFs();
        fs.delete.mockRejectedValueOnce(new Error('gone'));
        await expect(
            ai.txt2vid('edit', { inputVideo: new Blob(['v'], { type: 'video/mp4' }) }),
        ).resolves.toBeTruthy();
    });

    it('signs a signed-out website visitor in before choosing the app data path', async () => {
        const fs = stageFs();
        fakePuter.env = 'web';
        fakePuter.authToken = undefined;
        fakePuter.appID = undefined;
        fakePuter.ui = {
            authenticateWithPuter: vi.fn(async () => {
                fakePuter.authToken = 'signed-in-token';
                fakePuter.appID = 'site-app';
            }),
        };
        const image = new Blob(['png'], { type: 'image/png' });

        await ai.txt2vid('animate', { input_reference: image, last_frame: image });

        expect(fakePuter.ui.authenticateWithPuter).toHaveBeenCalledOnce();
        for ( const [path] of fs.write.mock.calls ) {
            expect(path).toMatch(/^~\/AppData\/site-app\/\.tmp\//);
        }
    });

    it('sends an image inline when it cannot be written, but fails a video', async () => {
        const fs = stageFs();
        fs.write.mockRejectedValue({ message: 'Storage capacity limit reached', code: 'storage_limit_reached' });
        const large = bigDataUri('image/png');

        await ai.txt2img({ prompt: 'a cat', input_image: large, maskImage: new Blob(['m'], { type: 'image/png' }) });
        expect(lastBody().args.input_image).toBe(large);
        expect(lastBody().args.maskImage).toBe(`data:image/png;base64,${Buffer.from('m').toString('base64')}`);
        expect(fs.delete).not.toHaveBeenCalled();

        await expect(
            ai.txt2vid('edit', { inputVideo: bigDataUri('video/mp4') }),
        ).rejects.toMatchObject({ code: 'storage_limit_reached' });
    });

    it('txt2img stages Blob input images and the mask', async () => {
        const fs = stageFs();
        FakeXHR.respondWith = () => ({ success: true, result: 'https://cdn.test/out.png' });
        const image = new Blob(['png'], { type: 'image/png' });

        await ai.txt2img({
            prompt: 'a cat',
            input_image: image,
            input_images: [image, 'https://example.com/c.png'],
            maskImage: image,
        });

        expect(fs.write).toHaveBeenCalledTimes(3);
        const args = lastBody().args;
        expect(args.input_image).toMatch(/staged-\d\.tmp$/);
        expect(args.input_images[0]).toMatch(/staged-\d\.tmp$/);
        expect(args.input_images[1]).toBe('https://example.com/c.png');
        expect(args.maskImage).toMatch(/staged-\d\.tmp$/);
        expect(fs.delete.mock.calls[0][0]).toHaveLength(3);
    });
});

describe('instance isolation', () => {
    it('driver calls use the constructor instance, not globalThis.puter', async () => {
        globalThis.puter = {
            ...makeFakePuter(),
            authToken: 'global-token',
            APIOrigin: 'https://global.test',
        };
        await ai.chat('hello');
        const request = FakeXHR.requests.at(-1);
        expect(request.url).toBe('https://api.test/drivers/call');
        expect(JSON.parse(request.requestBody).auth_token).toBe('test-token');
    });
});

describe('ai.listModels', () => {
    it('fetches the public models endpoint with the auth token', async () => {
        FakeXHR.respondWith = () => ({
            models: [
                { id: 'm1', provider: 'p1' },
                { id: 'm2', provider: 'p2' },
            ],
        });
        const models = await ai.listModels('p2');
        const request = FakeXHR.requests.at(-1);
        expect(request.method).toBe('GET');
        expect(request.url).toBe('https://api.test/puterai/chat/models/details?provider=p2');
        expect(request.requestHeaders).toEqual({ Authorization: 'Bearer test-token' });
        expect(models).toEqual([{ id: 'm2', provider: 'p2' }]);
    });

    it.each([404, 501])('falls back to the driver when the endpoint returns %s', async (status) => {
        FakeXHR.statusOverride = status;
        let driverCallArgs;
        fakePuter.drivers.call = async (...args) => {
            driverCallArgs = args;
            return { result: [{ id: 'm1', provider: 'p1' }] };
        };
        const models = await ai.listModels();
        expect(driverCallArgs).toEqual(['puter-chat-completion', 'ai-chat', 'models']);
        expect(models).toEqual([{ id: 'm1', provider: 'p1' }]);
    });

    it('listModelProviders deduplicates providers', async () => {
        FakeXHR.respondWith = () => ({
            models: [
                { id: 'a', provider: 'p1' },
                { id: 'b', provider: 'p2' },
                { id: 'c', provider: 'p1' },
            ],
        });
        const providers = await ai.listModelProviders();
        expect(providers).toEqual(['p1', 'p2']);
    });
});


describe('AI catalogue caching and options ownership', () => {
    it('deduplicates requests, caches successful results and returns independent values', async () => {
        FakeXHR.respondWith = () => ({ models: [{ id: 'm', provider: 'p', cost: { input: 1 } }] });
        const [a, b] = await Promise.all([ai.listModels(), ai.listModels()]);
        a[0].cost.input = 99;
        expect(b[0].cost.input).toBe(1);
        expect((await ai.listModels())[0].cost.input).toBe(1);
        expect(FakeXHR.requests).toHaveLength(1);
    });

    it('joins only a loaded catalogue in a Cloudflare Worker', async () => {
        vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
        try {
            FakeXHR.respondWith = () => ({ models: [{ id: 'm', provider: 'p' }] });
            await Promise.all([ai.listModels(), ai.listModels()]);
            expect(FakeXHR.requests).toHaveLength(2);
            expect(await ai.listModels()).toEqual([{ id: 'm', provider: 'p' }]);
            expect(FakeXHR.requests).toHaveLength(2);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('refreshes after expiry, auth changes and origin changes', async () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
        try {
            FakeXHR.respondWith = () => ({ models: [] });
            await ai.listModels();
            clock.mockReturnValue(61_001);
            await ai.listModels();
            fakePuter.authToken = 'new-token';
            await ai.listModels();
            fakePuter.APIOrigin = 'https://other.test';
            await ai.listModels();
            expect(FakeXHR.requests).toHaveLength(4);
        } finally { clock.mockRestore(); }
    });

    it('surfaces failures and does not cache them as an empty catalogue', async () => {
        FakeXHR.statusOverride = 500;
        FakeXHR.respondWith = () => ({ message: 'Unavailable', code: 'unavailable' });
        await expect(ai.listModels()).rejects.toMatchObject({ code: 'unavailable' });
        FakeXHR.statusOverride = 200;
        FakeXHR.respondWith = () => ({ models: [] });
        await expect(ai.listModels()).resolves.toEqual([]);
        expect(FakeXHR.requests).toHaveLength(2);
    });

    it('propagates legacy driver errors and rejects malformed catalogues', async () => {
        FakeXHR.statusOverride = 404;
        fakePuter.drivers.call = async () => { throw { message: 'Failed', code: 'failed' }; };
        await expect(ai.listModels()).rejects.toMatchObject({ code: 'failed' });
        FakeXHR.statusOverride = 200;
        FakeXHR.respondWith = () => ({ models: 'invalid' });
        await expect(ai.listModels()).rejects.toMatchObject({ code: 'invalid_response' });
    });

    it.each(['txt2img', 'txt2vid'])('%s accepts frozen options without changing paths or aliases', async (method) => {
        FakeXHR.respondWith = () => ({ success: true, result: { url: 'https://asset.test/output' } });
        const options = Object.freeze({ prompt: 'hello', duration: 5, puter_output_path: 'output' });
        const snapshot = { ...options };
        await ai[method](options);
        expect(options).toEqual(snapshot);
        await ai[method]('hello', options);
        expect(options).toEqual(snapshot);
    });
});


it('bounds catalogue cache entries per SDK instance', async () => {
    FakeXHR.respondWith = () => ({ models: [] });
    for (let i = 0; i < 33; i++) await ai.listModels(`provider-${i}`);
    await ai.listModels('provider-0');
    expect(FakeXHR.requests).toHaveLength(34);
});

it('returns stable errors to every caller sharing a failed catalogue request', async () => {
    FakeXHR.respondWith = () => { throw new TypeError('Transport failed'); };
    const results = await Promise.allSettled([ai.listModels(), ai.listModels()]);
    for (const result of results) {
        expect(result.status).toBe('rejected');
        expect(result.reason).toEqual({ message: 'Failed to fetch model catalogue.', code: 'network_error' });
    }
    expect(FakeXHR.requests).toHaveLength(1);
});
