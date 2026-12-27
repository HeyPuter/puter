import type {
    EmbeddedMetadata,
    MetadataValue,
} from '@heyputer/backend/src/stores/fileMetadata/types.js';
import { readImageBlocks, type ImageBlocks } from './containers.js';
import { FileRanges } from './fileRanges.js';
import { findIptcResource, readIptc, type IptcValues } from './iptc.js';
import { isPosition } from './position.js';
import { isStandardNamespace } from './standardNamespaces.js';
import { cleanText } from './text.js';
import { validGps, type ExifValues } from './tiff.js';
import {
    MAX_ITEM_CHARS,
    MAX_ITEMS,
    MAX_VALUE_CHARS,
    readXmp,
    XMP_NS,
    type XmpProperty,
} from './xmp.js';

/** What firmware writes as the description when nobody has. */
const PLACEHOLDER_DESCRIPTION =
    /^(olympus digital camera|minolta digital camera|konica minolta digital camera|sony dsc|kodak digital still camera|digital camera|default)$/i;

type XmpLookup = (uri: string, name: string) => string | string[] | undefined;

export const emptyEmbedded = (): EmbeddedMetadata => ({ fields: {} });

/**
 * Turn an image's blocks into what is stored. A block that can't be read is
 * skipped and reported in `problems`; the others still count.
 */
export const toEmbeddedMetadata = (
    blocks: ImageBlocks,
): { embedded: EmbeddedMetadata; problems: string[] } => {
    const problems: string[] = [];
    const attempt = <T>(what: string, fallback: T, read: () => T): T => {
        try {
            return read();
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            problems.push(`${what}: ${reason.slice(0, 200)}`);
            return fallback;
        }
    };

    const properties = attempt('xmp', [] as XmpProperty[], () =>
        blocks.xmp ? readXmp(blocks.xmp) : [],
    );
    const lookup: XmpLookup = (uri, name) =>
        properties.find((p) => p.uri === uri && p.name === name)?.value;
    const extended = blocks.extendedXmp;
    if (
        extended &&
        lookup(XMP_NS.xmpNote, 'HasExtendedXMP') === extended.guid
    ) {
        properties.push(
            ...attempt('extended xmp', [], () => readXmp(extended.packet)),
        );
    }
    const iptc = attempt('iptc', {} as IptcValues, () => {
        const block =
            blocks.iptc ??
            (blocks.photoshop && findIptcResource(blocks.photoshop));
        return block ? readIptc(block) : {};
    });
    const exif = blocks.exif ?? {};

    const gps = exif.gps ?? xmpGps(lookup);
    return {
        embedded: {
            fields: withOwnFields(
                standardFields(blocks, lookup, iptc, exif),
                properties,
            ),
            ...(gps ? { gps } : {}),
        },
        problems,
    };
};

/** As `toEmbeddedMetadata`, for a whole file; null when it isn't an image. */
export const parseImageMetadata = (
    bytes: Buffer,
): { embedded: EmbeddedMetadata; problems: string[] } | null => {
    const blocks = readImageBlocks(FileRanges.whole(bytes));
    return blocks && toEmbeddedMetadata(blocks);
};

type Candidate = string | string[] | undefined;

const isFilled = (value: Candidate): value is string | string[] =>
    value !== undefined && value.length > 0;

const standardFields = (
    blocks: ImageBlocks,
    xmp: XmpLookup,
    iptc: IptcValues,
    exif: ExifValues,
): Record<string, MetadataValue> => {
    const { dc, photoshop, tiff, exif: xmpExif, xmp: basic } = XMP_NS;
    const fields: Record<string, MetadataValue> = {};
    const text = (name: string, ...candidates: Candidate[]) => {
        for (const candidate of candidates) {
            if (!isFilled(candidate)) continue;
            const joined = Array.isArray(candidate)
                ? candidate.join(', ')
                : candidate;
            const clean = cleanText(joined, MAX_VALUE_CHARS);
            if (!clean) continue;
            fields[name] = clean;
            return;
        }
    };
    const described = [exif.description].filter(
        (value) => value && !PLACEHOLDER_DESCRIPTION.test(value),
    )[0];

    text(
        'title',
        xmp(dc, 'title'),
        iptc.title?.[0],
        xmp(photoshop, 'Headline'),
        iptc.headline?.[0],
        exif.title,
    );
    text(
        'description',
        xmp(dc, 'description'),
        iptc.description?.[0],
        described,
    );
    text(
        'creator',
        xmp(dc, 'creator'),
        iptc.creators,
        exif.artist,
        exif.author,
    );
    text('credit', xmp(photoshop, 'Credit'), iptc.credit?.[0]);
    text('copyright', xmp(dc, 'rights'), iptc.copyright?.[0], exif.copyright);
    text('city', xmp(photoshop, 'City'), iptc.city?.[0]);
    text('region', xmp(photoshop, 'State'), iptc.region?.[0]);
    text('country', xmp(photoshop, 'Country'), iptc.country?.[0]);
    text(
        'camera',
        cameraName(xmp(tiff, 'Make'), xmp(tiff, 'Model')),
        cameraName(exif.make, exif.model),
    );

    const tags = [xmp(dc, 'subject'), iptc.keywords, exif.keywords?.split(';')]
        .map(tagList)
        .find((list) => list.length > 0);
    if (tags) fields.tags = tags;

    const dateTaken = [
        xmp(photoshop, 'DateCreated'),
        xmp(xmpExif, 'DateTimeOriginal'),
        iptc.dateCreated?.[0],
        exif.dateTimeOriginal,
        xmp(basic, 'CreateDate'),
        exif.dateTimeDigitized,
    ]
        .map(calendarDate)
        .find((date) => date !== undefined);
    if (dateTaken) fields.dateTaken = dateTaken;

    if (blocks.width && blocks.height) {
        // Orientations 5 to 8 are shown turned a quarter.
        const turned = (exif.orientation ?? 1) >= 5 && exif.orientation! <= 8;
        fields.width = turned ? blocks.height : blocks.width;
        fields.height = turned ? blocks.width : blocks.height;
    }
    return fields;
};

const tagList = (value: Candidate): string[] => {
    if (!isFilled(value)) return [];
    const list = Array.isArray(value) ? value : [value];
    const clean = list
        .map((tag) => cleanText(tag, MAX_ITEM_CHARS))
        .filter(Boolean);
    return [...new Set(clean)].slice(0, MAX_ITEMS);
};

/** Models usually repeat the maker: "Canon" + "Canon EOS R5". */
const cameraName = (make: Candidate, model: Candidate): string | undefined => {
    const one = (value: Candidate) =>
        (Array.isArray(value) ? value[0] : value)?.trim() ?? '';
    const maker = one(make);
    const name = one(model);
    if (!name) return maker || undefined;
    const brand = maker.split(/\s+/)[0]!.toLowerCase();
    if (!brand || name.toLowerCase().startsWith(brand)) return name;
    return `${maker} ${name}`;
};

/**
 * `YYYY-MM-DD` from an XMP, EXIF or IPTC date. The date as written, with no
 * time zone applied; undefined when it names no day.
 */
const calendarDate = (value: Candidate): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const match = /^\s*(\d{4})[-:/]?(\d{2})[-:/]?(\d{2})(?!\d)/.exec(value);
    if (!match) return undefined;
    const [year, month, day] = match.slice(1).map(Number) as [
        number,
        number,
        number,
    ];
    if (year < 1800 || year > 2200) return undefined;
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
        return undefined;
    }
    return date.toISOString().slice(0, 10);
};

/** XMP writes a coordinate as `48,27.79N` or `48,27,47N`. */
const xmpGps = (xmp: XmpLookup): EmbeddedMetadata['gps'] => {
    const coordinate = (name: string, negative: string) => {
        const value = xmp(XMP_NS.exif, name);
        if (typeof value !== 'string') return undefined;
        const match =
            /^(\d{1,3}),(\d{1,2}(?:\.\d+)?)(?:,(\d{1,2}(?:\.\d+)?))?([NSEW])$/i.exec(
                value.trim(),
            );
        if (!match) return undefined;
        const degrees =
            Number(match[1]) +
            Number(match[2]) / 60 +
            Number(match[3] ?? 0) / 3600;
        return match[4]!.toUpperCase() === negative ? -degrees : degrees;
    };
    return validGps(
        coordinate('GPSLatitude', 'S'),
        coordinate('GPSLongitude', 'W'),
    );
};

/**
 * `fields` with the properties of the file's own namespaces, which describe the
 * photo in its owner's terms, by name: `Department` as `department`. Whatever
 * has the name already keeps it.
 */
const withOwnFields = (
    fields: Record<string, MetadataValue>,
    properties: XmpProperty[],
): Record<string, MetadataValue> => {
    for (const { uri, name, value } of properties) {
        const field = name.charAt(0).toLowerCase() + name.slice(1);
        if (
            !/^[a-z]/.test(field) ||
            Object.hasOwn(fields, field) ||
            isStandardNamespace(uri) ||
            isTooLong(value) ||
            isPosition(name, value)
        ) {
            continue;
        }
        fields[field] = value;
    }
    return fields;
};

/** Left out, as part of a value isn't what the file says. */
const isTooLong = (value: string | string[]): boolean =>
    typeof value === 'string'
        ? value.length > MAX_VALUE_CHARS
        : value.length > MAX_ITEMS ||
          value.some((item) => item.length > MAX_ITEM_CHARS);
