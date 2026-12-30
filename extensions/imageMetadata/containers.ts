import { inflateSync } from 'node:zlib';
import { FileRanges } from './fileRanges.js';
import { isTiff, readTiff, type ExifValues } from './tiff.js';

/** XMP, IPTC and Photoshop blocks larger than this are left unread. */
const MAX_BLOCK_BYTES = 1024 * 1024;
const MAX_CHUNKS = 4096;
/** PNGs up to this size are read whole. */
const SMALL_PNG_BYTES = 1024 * 1024;

const EXIF_HEADER = 'Exif\0\0';
const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
const EXTENDED_XMP_HEADER = 'http://ns.adobe.com/xmp/extension/\0';
const PHOTOSHOP_HEADER = 'Photoshop 3.0\0';
const PNG_XMP_KEYWORD = 'XML:com.adobe.xmp\0';
/** ITXt is the standard one for XMP; libvips writes zTXt. */
const PNG_TEXT: ReadonlySet<string> = new Set(['iTXt', 'zTXt', 'tEXt']);

export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'tiff';

/** The metadata blocks of an image file, not yet interpreted. */
export interface ImageBlocks {
    format: ImageFormat;
    /** As stored, before EXIF orientation. */
    width?: number;
    height?: number;
    exif?: ExifValues;
    xmp?: Buffer;
    /** XMP that didn't fit a JPEG's main packet, by the id that packet names. */
    extendedXmp?: { guid: string; packet: Buffer };
    /** Raw IPTC records. */
    iptc?: Buffer;
    /** Photoshop image resources, which may hold IPTC. */
    photoshop?: Buffer;
}

const startsWith = (bytes: Buffer, header: string) =>
    bytes.length >= header.length &&
    bytes.toString('latin1', 0, header.length) === header;

const readExif = (block: Buffer): ExifValues => {
    const body = startsWith(block, EXIF_HEADER)
        ? block.subarray(EXIF_HEADER.length)
        : block;
    return readTiff(FileRanges.whole(body), 0).exif;
};

/** Frame headers carry the size; C4, C8 and CC are other tables. */
const isFrameHeader = (marker: number) =>
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 &&
    marker !== 0xc8 &&
    marker !== 0xcc;

const readJpeg = (file: FileRanges): ImageBlocks => {
    const blocks: ImageBlocks = { format: 'jpeg' };
    const photoshop: Buffer[] = [];
    let photoshopBytes = 0;
    const extended = new ExtendedXmp();
    let at = 2;
    for (let i = 0; i < MAX_CHUNKS; i++) {
        const head = file.read(at, 4);
        if (!head || head[0] !== 0xff) break;
        const marker = head[1]!;
        if (marker === 0xff) {
            at += 1;
            continue;
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            at += 2;
            continue;
        }
        // Image data, or the end.
        if (marker === 0xda || marker === 0xd9) break;
        const length = head.readUInt16BE(2);
        if (length < 2) break;
        const isApp1 = marker === 0xe1;
        if (isApp1 || marker === 0xed || isFrameHeader(marker)) {
            const body = file.read(at + 4, length - 2);
            if (!body) break;
            if (isFrameHeader(marker)) {
                if (body.length >= 5) {
                    blocks.height = body.readUInt16BE(1);
                    blocks.width = body.readUInt16BE(3);
                }
            } else if (isApp1 && startsWith(body, EXIF_HEADER)) {
                blocks.exif ??= readExif(body);
            } else if (isApp1 && startsWith(body, XMP_HEADER)) {
                blocks.xmp ??= body.subarray(XMP_HEADER.length);
            } else if (isApp1 && startsWith(body, EXTENDED_XMP_HEADER)) {
                extended.add(body.subarray(EXTENDED_XMP_HEADER.length));
            } else if (!isApp1 && startsWith(body, PHOTOSHOP_HEADER)) {
                const part = body.subarray(PHOTOSHOP_HEADER.length);
                photoshopBytes += part.length;
                if (photoshopBytes <= MAX_BLOCK_BYTES) photoshop.push(part);
            }
        }
        at += 2 + length;
    }
    // A resource can run on into the next segment.
    if (photoshop.length > 0) blocks.photoshop = Buffer.concat(photoshop);
    blocks.extendedXmp = extended.assembled();
    return blocks;
};

/** Each part: the packet's id, its full length, this part's offset, bytes. */
class ExtendedXmp {
    #guid = '';
    #size = 0;
    #parts = new Map<number, Buffer>();

    add(segment: Buffer): void {
        if (segment.length < 40) return;
        const guid = segment.toString('latin1', 0, 32);
        const size = segment.readUInt32BE(32);
        if (size > MAX_BLOCK_BYTES) return;
        if (!this.#guid) {
            this.#guid = guid;
            this.#size = size;
        }
        if (guid !== this.#guid || size !== this.#size) return;
        this.#parts.set(segment.readUInt32BE(36), segment.subarray(40));
    }

    assembled(): { guid: string; packet: Buffer } | undefined {
        const parts: Buffer[] = [];
        let at = 0;
        while (at < this.#size) {
            const part = this.#parts.get(at);
            if (!part?.length) return undefined;
            parts.push(part);
            at += part.length;
        }
        if (at === 0 || at !== this.#size) return undefined;
        return { guid: this.#guid, packet: Buffer.concat(parts) };
    }
}

const readPng = (file: FileRanges): ImageBlocks => {
    const blocks: ImageBlocks = { format: 'png' };
    let at = 8;
    let inImageData = false;
    let hasXmp = false;
    for (let i = 0; i < MAX_CHUNKS; i++) {
        // Past the image data of a large one only what is already loaded is
        // worth a look: its thousands of small chunks can't be skipped in one
        // go.
        const peeks = inImageData && file.size > SMALL_PNG_BYTES;
        const head = peeks ? file.peek(at, 8) : file.read(at, 8);
        if (!head) break;
        const length = head.readUInt32BE(0);
        const type = head.toString('latin1', 4, 8);
        if (type === 'IEND') break;
        if (type === 'IDAT') inImageData = true;
        const wanted = type === 'IHDR' || type === 'eXIf' || PNG_TEXT.has(type);
        if (wanted && length <= MAX_BLOCK_BYTES) {
            const body = peeks
                ? file.peek(at + 8, length)
                : file.read(at + 8, length);
            if (!body) break;
            if (type === 'IHDR' && length >= 8) {
                blocks.width = body.readUInt32BE(0);
                blocks.height = body.readUInt32BE(4);
            } else if (type === 'eXIf') {
                blocks.exif ??= readExif(body);
            } else if (!hasXmp && startsWith(body, PNG_XMP_KEYWORD)) {
                // Just the first, readable or not: each could take inflating.
                hasXmp = true;
                blocks.xmp = readPngText(
                    type,
                    body.subarray(PNG_XMP_KEYWORD.length),
                );
            }
        }
        at += 12 + length;
    }
    return blocks;
};

/** A text chunk's text, from what follows its keyword. */
const readPngText = (type: string, body: Buffer): Buffer | undefined => {
    if (type === 'tEXt') return body;
    let text = body.subarray(1);
    if (type === 'iTXt') {
        // Flags, then a language and a translated keyword, NUL-terminated.
        const languageEnd = body.indexOf(0, 2);
        const translationEnd = body.indexOf(0, languageEnd + 1);
        if (languageEnd === -1 || translationEnd === -1) return undefined;
        text = body.subarray(translationEnd + 1);
        if (body[0] !== 1) return text;
    }
    try {
        return inflateSync(text, { maxOutputLength: MAX_BLOCK_BYTES });
    } catch {
        return undefined;
    }
};

const readWebp = (file: FileRanges): ImageBlocks => {
    const blocks: ImageBlocks = { format: 'webp' };
    const extension = { exif: false, xmp: false };
    let at = 12;
    for (let i = 0; i < MAX_CHUNKS; i++) {
        const head = file.read(at, 8);
        if (!head) break;
        const type = head.toString('latin1', 0, 4);
        const length = head.readUInt32LE(4);
        if (type === 'VP8X') {
            const body = file.read(at + 8, 10);
            if (!body) break;
            extension.exif = (body[0]! & 0x08) !== 0;
            extension.xmp = (body[0]! & 0x04) !== 0;
            blocks.width = body.readUIntLE(4, 3) + 1;
            blocks.height = body.readUIntLE(7, 3) + 1;
        } else if (type === 'VP8 ' && blocks.width === undefined) {
            const body = file.read(at + 8, 10);
            if (!body) break;
            blocks.width = body.readUInt16LE(6) & 0x3fff;
            blocks.height = body.readUInt16LE(8) & 0x3fff;
        } else if (type === 'VP8L' && blocks.width === undefined) {
            const body = file.read(at + 8, 5);
            if (!body) break;
            const bits = body.readUInt32LE(1);
            blocks.width = (bits & 0x3fff) + 1;
            blocks.height = ((bits >>> 14) & 0x3fff) + 1;
        } else if (
            (type === 'EXIF' || type === 'XMP ') &&
            length <= MAX_BLOCK_BYTES
        ) {
            const body = file.read(at + 8, length);
            if (!body) break;
            if (type === 'EXIF') blocks.exif ??= readExif(body);
            else blocks.xmp ??= body;
        }
        // Metadata comes after the image data, and only if VP8X says so.
        if (
            (!extension.exif || blocks.exif) &&
            (!extension.xmp || blocks.xmp)
        ) {
            if (blocks.width !== undefined) break;
        }
        at += 8 + length + (length % 2);
    }
    return blocks;
};

const readTiffFile = (file: FileRanges): ImageBlocks => {
    const { exif, tiff } = readTiff(file, MAX_BLOCK_BYTES);
    return { format: 'tiff', exif, ...tiff };
};

/**
 * Find the metadata blocks of a JPEG, PNG, WebP or TIFF; null for anything
 * else. While `file.missing` is set the result is incomplete.
 */
export const readImageBlocks = (file: FileRanges): ImageBlocks | null => {
    const head = file.read(0, Math.min(12, file.size));
    if (!head || head.length < 12) return null;
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
        return readJpeg(file);
    }
    if (head.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') {
        return readPng(file);
    }
    if (startsWith(head, 'RIFF') && head.toString('latin1', 8) === 'WEBP') {
        return readWebp(file);
    }
    return isTiff(head) ? readTiffFile(file) : null;
};
