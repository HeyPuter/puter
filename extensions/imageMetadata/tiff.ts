import type { FileRanges } from './fileRanges.js';
import { decodeText, decodeUtf16 } from './text.js';

const MAX_IFD_ENTRIES = 1024;
const MAX_TEXT_BYTES = 64 * 1024;

const TYPE_SIZES: Record<number, number> = {
    1: 1, // BYTE
    2: 1, // ASCII
    3: 2, // SHORT
    4: 4, // LONG
    5: 8, // RATIONAL
    6: 1, // SBYTE
    7: 1, // UNDEFINED
    8: 2, // SSHORT
    9: 4, // SLONG
    10: 8, // SRATIONAL
    13: 4, // IFD
};

const TAG = {
    imageWidth: 0x0100,
    imageHeight: 0x0101,
    imageDescription: 0x010e,
    make: 0x010f,
    model: 0x0110,
    orientation: 0x0112,
    artist: 0x013b,
    xmp: 0x02bc,
    copyright: 0x8298,
    iptc: 0x83bb,
    photoshop: 0x8649,
    exifIfd: 0x8769,
    gpsIfd: 0x8825,
    dateTimeOriginal: 0x9003,
    dateTimeDigitized: 0x9004,
    xpTitle: 0x9c9b,
    xpAuthor: 0x9c9d,
    xpKeywords: 0x9c9e,
} as const;

const GPS = { latRef: 1, lat: 2, lonRef: 3, lon: 4 } as const;

export interface ExifValues {
    description?: string;
    make?: string;
    model?: string;
    artist?: string;
    copyright?: string;
    dateTimeOriginal?: string;
    dateTimeDigitized?: string;
    title?: string;
    keywords?: string;
    author?: string;
    orientation?: number;
    gps?: { latitude: number; longitude: number };
}

/** What a TIFF file holds besides EXIF; an EXIF block has none of it. */
export interface TiffFileValues {
    width?: number;
    height?: number;
    xmp?: Buffer;
    iptc?: Buffer;
    photoshop?: Buffer;
}

interface IfdEntry {
    type: number;
    count: number;
    offset: number;
    byteLength: number;
}

class TiffReader {
    #file: FileRanges;
    #littleEndian: boolean;

    constructor(file: FileRanges, littleEndian: boolean) {
        this.#file = file;
        this.#littleEndian = littleEndian;
    }

    u16(bytes: Buffer, at: number): number {
        return this.#littleEndian
            ? bytes.readUInt16LE(at)
            : bytes.readUInt16BE(at);
    }

    u32(bytes: Buffer, at: number): number {
        return this.#littleEndian
            ? bytes.readUInt32LE(at)
            : bytes.readUInt32BE(at);
    }

    ifd(offset: number): Map<number, IfdEntry> {
        const entries = new Map<number, IfdEntry>();
        const head = this.#file.read(offset, 2);
        if (!head) return entries;
        const count = this.u16(head, 0);
        if (count > MAX_IFD_ENTRIES) return entries;
        const table = this.#file.read(offset + 2, count * 12);
        if (!table) return entries;
        for (let at = 0; at < table.length; at += 12) {
            const type = this.u16(table, at + 2);
            const valueCount = this.u32(table, at + 4);
            const byteLength = (TYPE_SIZES[type] ?? 0) * valueCount;
            if (byteLength === 0) continue;
            const inline = byteLength <= 4;
            entries.set(this.u16(table, at), {
                type,
                count: valueCount,
                byteLength,
                offset: inline ? offset + 2 + at + 8 : this.u32(table, at + 8),
            });
        }
        return entries;
    }

    bytes(entry: IfdEntry | undefined, maxBytes: number): Buffer | undefined {
        if (!entry || entry.byteLength > maxBytes) return undefined;
        return this.#file.read(entry.offset, entry.byteLength) ?? undefined;
    }

    number(entry: IfdEntry | undefined): number | undefined {
        const bytes = this.bytes(entry, 4);
        if (!entry || !bytes) return undefined;
        if (entry.type === 3) return this.u16(bytes, 0);
        if (entry.type === 4 || entry.type === 13) return this.u32(bytes, 0);
        return undefined;
    }

    /** NUL separates the parts of a value that has several. */
    text(entry: IfdEntry | undefined): string | undefined {
        const bytes = this.bytes(entry, MAX_TEXT_BYTES);
        if (!bytes) return undefined;
        return (
            decodeText(bytes)
                .split('\0')
                .map((part) => part.trim())
                .filter(Boolean)
                .join('; ') || undefined
        );
    }

    /** The Windows `XP*` tags: UTF-16, NUL-terminated. */
    wideText(entry: IfdEntry | undefined): string | undefined {
        const bytes = this.bytes(entry, MAX_TEXT_BYTES);
        return bytes && (decodeUtf16(bytes).split('\0')[0] || undefined);
    }

    /** Degrees, minutes and seconds as decimal degrees. */
    degrees(entry: IfdEntry | undefined): number | undefined {
        if (entry?.type !== 5 || entry.count < 1 || entry.count > 3) {
            return undefined;
        }
        const bytes = this.bytes(entry, 24);
        if (!bytes) return undefined;
        let degrees = 0;
        for (let i = 0; i < entry.count; i++) {
            const denominator = this.u32(bytes, i * 8 + 4);
            const numerator = this.u32(bytes, i * 8);
            // Cameras write 0/0 for a part they don't have.
            if (denominator === 0) {
                if (i === 0 || numerator !== 0) return undefined;
                continue;
            }
            degrees += numerator / denominator / 60 ** i;
        }
        return degrees;
    }
}

/** Both zero is what a device without a fix writes. */
export const validGps = (
    latitude: number | undefined,
    longitude: number | undefined,
): { latitude: number; longitude: number } | undefined => {
    if (latitude === undefined || longitude === undefined) return undefined;
    if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) {
        return undefined;
    }
    if (latitude === 0 && longitude === 0) return undefined;
    const round = (value: number) => Math.round(value * 1e7) / 1e7;
    return { latitude: round(latitude), longitude: round(longitude) };
};

const readGps = (tiff: TiffReader, offset: number) => {
    const ifd = tiff.ifd(offset);
    const signed = (value: IfdEntry | undefined, ref: IfdEntry | undefined) => {
        const degrees = tiff.degrees(value);
        const side = tiff.text(ref)?.toUpperCase();
        return side === 'S' || side === 'W' ? degrees && -degrees : degrees;
    };
    return validGps(
        signed(ifd.get(GPS.lat), ifd.get(GPS.latRef)),
        signed(ifd.get(GPS.lon), ifd.get(GPS.lonRef)),
    );
};

export const isTiff = (head: Buffer): boolean => {
    const magic = head.subarray(0, 4).toString('latin1');
    return magic === 'II*\0' || magic === 'MM\0*';
};

/**
 * Read a TIFF structure: an EXIF block, or a whole TIFF file. `blockLimit` caps
 * the XMP, IPTC and Photoshop blocks a file may hold.
 */
export const readTiff = (
    file: FileRanges,
    blockLimit: number,
): { exif: ExifValues; tiff: TiffFileValues } => {
    const head = file.read(0, 8);
    if (!head || !isTiff(head)) return { exif: {}, tiff: {} };
    const tiff = new TiffReader(file, head[0] === 0x49);
    const main = tiff.ifd(tiff.u32(head, 4));
    const exifOffset = tiff.number(main.get(TAG.exifIfd));
    const gpsOffset = tiff.number(main.get(TAG.gpsIfd));
    const exif = exifOffset ? tiff.ifd(exifOffset) : new Map<number, never>();
    return {
        exif: {
            description: tiff.text(main.get(TAG.imageDescription)),
            make: tiff.text(main.get(TAG.make)),
            model: tiff.text(main.get(TAG.model)),
            artist: tiff.text(main.get(TAG.artist)),
            copyright: tiff.text(main.get(TAG.copyright)),
            title: tiff.wideText(main.get(TAG.xpTitle)),
            author: tiff.wideText(main.get(TAG.xpAuthor)),
            keywords: tiff.wideText(main.get(TAG.xpKeywords)),
            orientation: tiff.number(main.get(TAG.orientation)),
            dateTimeOriginal: tiff.text(exif.get(TAG.dateTimeOriginal)),
            dateTimeDigitized: tiff.text(exif.get(TAG.dateTimeDigitized)),
            gps: gpsOffset ? readGps(tiff, gpsOffset) : undefined,
        },
        tiff: {
            width: tiff.number(main.get(TAG.imageWidth)),
            height: tiff.number(main.get(TAG.imageHeight)),
            xmp: tiff.bytes(main.get(TAG.xmp), blockLimit),
            iptc: tiff.bytes(main.get(TAG.iptc), blockLimit),
            photoshop: tiff.bytes(main.get(TAG.photoshop), blockLimit),
        },
    };
};
