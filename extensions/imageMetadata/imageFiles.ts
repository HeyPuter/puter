import type { FSEntry } from '@heyputer/backend/src/stores/fs/FSEntry.js';
import type { Readable } from 'node:stream';

export const hasOwnBytes = (entry: FSEntry): boolean =>
    !entry.isDir &&
    !entry.isShortcut &&
    !entry.isSymlink &&
    entry.bucket !== null;

/** A file with bytes of its own whose name ends in one of `extensions`. */
export const isFileNamed = (entry: FSEntry, extensions: RegExp): boolean =>
    hasOwnBytes(entry) && extensions.test(entry.name);

/**
 * Read `body` up to `maxBytes` and stop there; `complete` is false if it went
 * on.
 */
export const readUpTo = async (
    body: Readable,
    maxBytes: number,
): Promise<{ bytes: Buffer; complete: boolean }> => {
    const chunks: Buffer[] = [];
    let length = 0;
    // Leaving the loop early destroys the stream.
    for await (const chunk of body as AsyncIterable<Buffer>) {
        chunks.push(chunk);
        length += chunk.length;
        if (length > maxBytes) break;
    }
    const bytes = Buffer.concat(chunks);
    return {
        bytes: bytes.subarray(0, maxBytes),
        complete: length <= maxBytes,
    };
};
