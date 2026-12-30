import { decodeText } from './text.js';

const MAX_DATASETS = 4096;
const IPTC_RESOURCE = 0x0404;
const UTF8_MARKER = '\x1b%G';

const utf8 = new TextDecoder('utf-8');

/** Editorial fields, by their dataset number in record 2. */
const DATASETS: Record<number, keyof IptcValues> = {
    5: 'title',
    25: 'keywords',
    55: 'dateCreated',
    80: 'creators',
    90: 'city',
    95: 'region',
    101: 'country',
    105: 'headline',
    110: 'credit',
    116: 'copyright',
    120: 'description',
};

/** Every value of each field, in file order. */
export interface IptcValues {
    title?: string[];
    keywords?: string[];
    dateCreated?: string[];
    creators?: string[];
    city?: string[];
    region?: string[];
    country?: string[];
    headline?: string[];
    credit?: string[];
    copyright?: string[];
    description?: string[];
}

/** The IPTC block among Photoshop's image resources. */
export const findIptcResource = (resources: Buffer): Buffer | undefined => {
    let at = 0;
    while (at + 12 <= resources.length) {
        if (resources.toString('latin1', at, at + 4) !== '8BIM') return;
        const id = resources.readUInt16BE(at + 4);
        // A length-prefixed name, then the data; both padded to even lengths.
        const nameLength = resources[at + 6]! + 1;
        const sizeAt = at + 6 + nameLength + (nameLength % 2);
        if (sizeAt + 4 > resources.length) return;
        const size = resources.readUInt32BE(sizeAt);
        const dataAt = sizeAt + 4;
        if (id === IPTC_RESOURCE) {
            return resources.subarray(dataAt, dataAt + size);
        }
        at = dataAt + size + (size % 2);
    }
    return undefined;
};

export const readIptc = (block: Buffer): IptcValues => {
    const found: Array<[keyof IptcValues, Buffer]> = [];
    let declaredUtf8 = false;
    let at = 0;
    for (let i = 0; i < MAX_DATASETS && at + 5 <= block.length; i++) {
        if (block[at] !== 0x1c) break;
        const record = block[at + 1]!;
        const dataset = block[at + 2]!;
        let length = block.readUInt16BE(at + 3);
        at += 5;
        if (length & 0x8000) {
            // Extended: the low bits say how many bytes hold the real length.
            const lengthBytes = length & 0x7fff;
            if (lengthBytes < 1 || lengthBytes > 4) break;
            if (at + lengthBytes > block.length) break;
            length = block.readUIntBE(at, lengthBytes);
            at += lengthBytes;
        }
        if (at + length > block.length) break;
        const value = block.subarray(at, at + length);
        at += length;
        if (record === 1 && dataset === 90) {
            declaredUtf8 = value.toString('latin1') === UTF8_MARKER;
        } else if (record === 2 && DATASETS[dataset]) {
            found.push([DATASETS[dataset], value]);
        }
    }
    const values: IptcValues = {};
    for (const [field, bytes] of found) {
        const text = declaredUtf8 ? utf8.decode(bytes) : decodeText(bytes);
        (values[field] ??= []).push(text);
    }
    return values;
};
