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
 * Token estimates for prompts we haven't sent yet and completions the upstream
 * never told us the size of.
 *
 * Two things use these and neither can be exact: the credit gate, which has to
 * decide whether a request is affordable before anyone has counted its tokens,
 * and the fallback charge for a stream that produced output but no usage
 * report. Both are better served by a rough number than by the zero they would
 * otherwise use — a prompt whose cost is estimated at nothing is a prompt that
 * passes every gate.
 */

import {
    createWordScanBudget,
    estimateTextTokens,
    type WordScanBudget,
} from '../../../shared/tokenEstimate.js';
import { countPdfPages } from '../../../shared/pdfPages.js';
import { mediaUrlOf } from './mediaParts.js';

// Re-exported so existing consumers keep one import site for all estimators.
export { estimateTextTokens } from '../../../shared/tokenEstimate.js';

/** Bytes of an inline (base64) attachment per token; see `addAttachment`. */
const ATTACHMENT_BYTES_PER_TOKEN = 150;

/**
 * What an attachment we can't measure is assumed to cost — a remote URL, or a
 * `puter_path` we haven't read yet. Roughly a full-frame image at Anthropic's
 * `(w*h)/750`, which is the largest an image gets before providers downscale.
 */
export const UNMEASURED_ATTACHMENT_TOKENS = 1500;

/** The most an image costs once its provider has downscaled it. */
const IMAGE_TOKEN_CEILING = 5000;

/**
 * What a PDF page is assumed to cost: Anthropic bills 1,500 to 3,000 tokens of
 * text a page plus the page as an image.
 */
const PDF_PAGE_TOKENS = 2500;

/** PDF bytes scanned for page objects, across one prompt. */
const PDF_SCAN_BYTES = 8 * 1024 * 1024;

/** Object-stream bytes those scans may inflate, split between the PDFs. */
const PDF_INFLATED_BYTES = 16 * 1024 * 1024;

/** `%PDF-` in base64. */
const PDF_BASE64_PREFIX = 'JVBERi0';

/** Base64 carries 3 bytes in every 4 characters. */
const BASE64_BYTES_PER_CHAR = 3 / 4;

/** Characters per token, for output we only ever saw as text. */
const OUTPUT_CHARS_PER_TOKEN = 4;

/** The size-based estimate an attachment of `bytes` gets. */
export const estimateAttachmentTokens = (bytes: number): number =>
    Math.ceil(bytes / ATTACHMENT_BYTES_PER_TOKEN);

type ContentPart = Record<string, unknown>;

/** A prompt's estimated tokens, and the most they could come to. */
export interface PromptEstimate {
    tokens: number;
    /**
     * Text at a token a byte, images at the most Claude or Gemini bills.
     * `Infinity` with an inline part no bound is known for. Parts a provider's
     * counter can't read either (remote URLs, Puter files) add only their
     * estimate.
     */
    ceiling: number;
    /** Whether any part is an attachment, or a part this doesn't know. */
    media: boolean;
    /**
     * Whether a document is given by URL. Only the model's provider reads it,
     * so neither number above, nor a provider's token count, covers its
     * length.
     */
    unreadDocument: boolean;
}

interface Tally extends PromptEstimate {
    budget: WordScanBudget;
    /** Inline PDFs, with the tokens their bytes were charged. */
    pdfs: Array<{ base64: string; tokens: number }>;
}

const addText = (tally: Tally, text: string): void => {
    tally.tokens += estimateTextTokens(text, tally.budget);
    tally.ceiling += Buffer.byteLength(text);
};

const addSerialized = (tally: Tally, value: unknown): void =>
    addText(
        tally,
        typeof value === 'string' ? value : JSON.stringify(value ?? ''),
    );

const addUnmeasured = (tally: Tally): void => {
    tally.tokens += UNMEASURED_ATTACHMENT_TOKENS;
    tally.ceiling += UNMEASURED_ATTACHMENT_TOKENS;
    tally.media = true;
};

const addUnreadDocument = (tally: Tally): void => {
    addUnmeasured(tally);
    tally.unreadDocument = true;
};

const isDataUri = (value: string): boolean => /^data:/i.test(value);

/**
 * Adds an attachment from whatever we can see of it.
 *
 * Inline payloads are measured; anything referenced by URL or FS path is
 * charged the flat unmeasured estimate rather than nothing, because "we can't
 * see it" and "it's free" are not the same answer.
 */
const addAttachment = (tally: Tally, value: unknown, image: boolean): void => {
    if (typeof value !== 'string' || value === '') return addUnmeasured(tally);
    const dataUri = isDataUri(value);
    if (!dataUri && /^[a-z][a-z0-9+.-]*:/i.test(value)) {
        return image ? addUnmeasured(tally) : addUnreadDocument(tally);
    }
    // A data URI, or something that isn't a URI at all — a bare base64
    // payload or an FS path. Only the first is measurable; a short string
    // measures short, which the floor below covers.
    const comma = dataUri ? value.indexOf(',') : -1;
    const payload = comma === -1 ? value : value.slice(comma + 1);
    const bytes = Math.floor(payload.length * BASE64_BYTES_PER_CHAR);
    const tokens = Math.max(
        estimateAttachmentTokens(bytes),
        dataUri ? 0 : UNMEASURED_ATTACHMENT_TOKENS,
    );
    if (payload.startsWith(PDF_BASE64_PREFIX)) {
        tally.pdfs.push({ base64: payload, tokens });
    }
    tally.tokens += tokens;
    tally.ceiling +=
        image && (!dataUri || /^data:image\//i.test(value))
            ? Math.max(tokens, IMAGE_TOKEN_CEILING)
            : Number.POSITIVE_INFINITY;
    tally.media = true;
};

/** Adds `p` if it is an attachment; false for a part that isn't one. */
const addAttachmentPart = (tally: Tally, p: ContentPart): boolean => {
    // OpenAI-style `{ image_url: { url } }` (or the flattened string form).
    if (p.image_url) {
        const url =
            typeof p.image_url === 'string'
                ? p.image_url
                : (p.image_url as ContentPart).url;
        addAttachment(tally, url, true);
        return true;
    }

    // Anthropic-style `{ source: { data | url } }`. A document's text or
    // content source is prompt text, as are its title and context.
    if (p.source && typeof p.source === 'object') {
        const source = p.source as ContentPart;
        tally.media = true;
        if (typeof p.title === 'string') addText(tally, p.title);
        if (typeof p.context === 'string') addText(tally, p.context);
        if (source.type === 'text' && typeof source.data === 'string') {
            addText(tally, source.data);
        } else if (source.type === 'content') {
            addContent(tally, source.content);
        } else if (typeof source.data === 'string') {
            addAttachment(tally, source.data, p.type === 'image');
        } else if (p.type === 'image') {
            addUnmeasured(tally);
        } else {
            addUnreadDocument(tally);
        }
        return true;
    }

    // OpenAI-style files: `{ file: { file_data } }`, or the fields beside
    // `type` with a `file_url` as the other source.
    if (p.type === 'file' || p.type === 'input_file') {
        const file = (
            p.file && typeof p.file === 'object' ? p.file : p
        ) as ContentPart;
        const data = file.file_data ?? file.file_url;
        if (typeof data === 'string') {
            addAttachment(tally, data, false);
            return true;
        }
    }

    // Puter's own reference — resolved to an upload by the provider, so its
    // size isn't knowable here.
    if (p.puter_path) {
        addUnmeasured(tally);
        return true;
    }

    if (typeof p.data === 'string' || typeof p.b64_json === 'string') {
        addAttachment(tally, p.data ?? p.b64_json, false);
        return true;
    }

    return false;
};

/**
 * Adds a tool result's content. An image or document among its blocks counts as
 * an attachment: as text, the base64 of a screenshot reads as many times the
 * tokens the image costs.
 */
const addToolResult = (tally: Tally, content: unknown): void => {
    if (!Array.isArray(content)) return addSerialized(tally, content);
    for (const item of content) {
        if (!item || typeof item !== 'object') {
            addSerialized(tally, item);
            continue;
        }
        const block = item as ContentPart;
        if (addAttachmentPart(tally, block)) continue;
        addSerialized(tally, block);
        // Priced as its JSON, but not text another model can count for it.
        if (typeof block.text !== 'string') tally.media = true;
    }
};

/**
 * Adds one normalized content part.
 *
 * Every part shape any provider accepts has to land somewhere here: the text
 * ones on the text estimator, the rest on `addAttachment`. A part nobody
 * recognises is charged the unmeasured estimate — the alternative is a content
 * type nobody has taught the gate about arriving for free.
 */
const addPart = (tally: Tally, part: unknown): void => {
    if (typeof part === 'string') return addText(tally, part);
    if (!part || typeof part !== 'object') return;

    const p = part as ContentPart;

    if (typeof p.text === 'string') {
        addText(tally, p.text);
        // A text part is only its text; a media part's caption leaves the
        // media to count below.
        if (
            typeof p.type !== 'string' ||
            p.type === 'text' ||
            p.type.endsWith('_text')
        ) {
            return;
        }
    }

    // A replayed model-handoff marker; the upstream never renders it.
    if (p.type === 'fallback') return;

    // Model-output shapes replayed as history: Anthropic thinking blocks,
    // our own streamed `reasoning` chunks, OpenAI refusals. All text — they
    // must not fall through to the attachment default below, which would
    // price a few sentences of reasoning like a full-frame image.
    if (typeof p.thinking === 'string') return addText(tally, p.thinking);
    if (typeof p.reasoning === 'string') return addText(tally, p.reasoning);
    if (typeof p.refusal === 'string') return addText(tally, p.refusal);

    if (addAttachmentPart(tally, p)) return;

    // Tool traffic: arguments and results are text once serialized.
    if (p.type === 'tool_use' && p.input !== undefined) {
        if (typeof p.id === 'string') addText(tally, p.id);
        if (typeof p.name === 'string') addText(tally, p.name);
        return addSerialized(tally, p.input);
    }
    if (p.type === 'tool_result') return addToolResult(tally, p.content);
    if (p.type === 'compaction') {
        return addSerialized(tally, p.encrypted_content);
    }

    // A remote video is fetched only for the completion, never for a count.
    const videoUrl = mediaUrlOf(p.video_url);
    if (videoUrl !== undefined && !isDataUri(videoUrl)) {
        return addUnmeasured(tally);
    }

    tally.tokens += UNMEASURED_ATTACHMENT_TOKENS;
    tally.ceiling = Number.POSITIVE_INFINITY;
    tally.media = true;
};

const addContent = (tally: Tally, content: unknown): void => {
    if (typeof content === 'string') {
        addText(tally, content);
    } else if (Array.isArray(content)) {
        for (const part of content) addPart(tally, part);
    } else if (content) {
        addPart(tally, content);
    }
};

/** What a provider replays of OpenAI-style tool calls: IDs, names, arguments. */
const addToolCalls = (tally: Tally, calls: unknown[]): void => {
    for (const call of calls) {
        const id = (call as ContentPart | null)?.id;
        const fn = (call as ContentPart | null)?.function as
            | ContentPart
            | undefined;
        if (typeof id === 'string') addText(tally, id);
        if (typeof fn?.name === 'string') addText(tally, fn.name);
        if (fn?.arguments !== undefined) addSerialized(tally, fn.arguments);
    }
};

/** A tool without its `input_examples`, which only Claude is sent. */
const withoutInputExamples = (tool: unknown): unknown => {
    if (!tool || typeof tool !== 'object' || !('input_examples' in tool)) {
        return tool;
    }
    const { input_examples: _examples, ...rest } = tool as ContentPart;
    return rest;
};

/** The prompt's parts and tool list, before PDFs are scanned for pages. */
const tallyPrompt = (messages: unknown, tools?: unknown): Tally => {
    const tally: Tally = {
        tokens: 0,
        ceiling: 0,
        media: false,
        unreadDocument: false,
        budget: createWordScanBudget(),
        pdfs: [],
    };
    for (const message of Array.isArray(messages) ? messages : []) {
        if (typeof message === 'string') {
            addText(tally, message);
        } else if (message && typeof message === 'object') {
            const { content, tool_calls } = message as ContentPart;
            addContent(tally, content);
            // Calls kept beside text; without text they became `tool_use` parts.
            if (Array.isArray(tool_calls)) addToolCalls(tally, tool_calls);
        }
    }
    if (Array.isArray(tools) && tools.length > 0) {
        // Claude's `requestPricing` adds the examples it sends.
        tally.tokens += estimateTextTokens(
            JSON.stringify(tools.map(withoutInputExamples)),
            tally.budget,
        );
        tally.ceiling += Buffer.byteLength(JSON.stringify(tools));
    }
    return tally;
};

/**
 * What each PDF costs by its page count, 0 for one whose pages can't be
 * counted. `read` returns up to `maxBytes` of a PDF, and is called for one PDF
 * at a time so their scans hold one inflated stream at once.
 */
export const estimatePdfPageTokens = async (
    pdfs: Array<{ read: (maxBytes: number) => Buffer }>,
): Promise<number[]> => {
    const tokens = pdfs.map(() => 0);
    let scanBytes = PDF_SCAN_BYTES;
    const maxInflatedBytes = Math.floor(
        PDF_INFLATED_BYTES / Math.max(1, pdfs.length),
    );
    for (let i = 0; i < pdfs.length && scanBytes > 0; i++) {
        const bytes = pdfs[i]!.read(scanBytes);
        scanBytes -= Math.min(bytes.length, scanBytes);
        const pages = await countPdfPages(bytes, { maxInflatedBytes });
        tokens[i] = (pages ?? 0) * PDF_PAGE_TOKENS;
    }
    return tokens;
};

/**
 * A prompt's estimate across every content part it carries and its tool list,
 * which is priced as the JSON it serializes to. A PDF costs at least
 * `PDF_PAGE_TOKENS` a page, since a text PDF is a few kilobytes a page.
 */
export const estimatePrompt = async (
    messages: unknown,
    tools?: unknown,
): Promise<PromptEstimate> => {
    const tally = tallyPrompt(messages, tools);
    const pageTokens = await estimatePdfPageTokens(
        tally.pdfs.map(({ base64 }) => ({
            read: (maxBytes) =>
                Buffer.from(
                    base64.slice(0, Math.ceil(maxBytes / 3) * 4),
                    'base64',
                ),
        })),
    );
    tally.pdfs.forEach((pdf, i) => {
        tally.tokens += Math.max(0, pageTokens[i]! - pdf.tokens);
    });
    return {
        tokens: tally.tokens,
        ceiling: tally.ceiling,
        media: tally.media,
        unreadDocument: tally.unreadDocument,
    };
};

/**
 * Tokens a prompt is worth, across every content part it carries, without
 * `estimatePrompt`'s PDF page floor.
 */
export const estimatePromptTokens = (messages: unknown): number =>
    tallyPrompt(messages).tokens;

/**
 * Tokens a completion we only saw as streamed characters is worth. For a stream
 * that ended without a usage report, this is what it gets billed on.
 */
export const estimateOutputTokens = (chars: number): number => {
    if (!Number.isFinite(chars) || chars <= 0) return 0;
    return Math.ceil(chars / OUTPUT_CHARS_PER_TOKEN);
};
