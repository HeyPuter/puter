const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const windows1252 = new TextDecoder('windows-1252');
const utf16le = new TextDecoder('utf-16le');

/** UTF-8 where the bytes are valid UTF-8, else what older software wrote. */
export const decodeText = (bytes: Buffer): string => {
    try {
        return strictUtf8.decode(bytes);
    } catch {
        return windows1252.decode(bytes);
    }
};

export const decodeUtf16 = (bytes: Buffer): string => utf16le.decode(bytes);

/** Trimmed, without control characters, cut to `maxLength` UTF-16 units. */
export const cleanText = (text: string, maxLength: number): string => {
    const clean = text
        .slice(0, maxLength * 2)
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
        .trim();
    if (clean.length <= maxLength) return clean;
    // Never half of a surrogate pair.
    const end = /[\ud800-\udbff]/.test(clean[maxLength - 1]!)
        ? maxLength - 1
        : maxLength;
    return clean.slice(0, end).trimEnd();
};
