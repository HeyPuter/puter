import { SaxesParser } from 'saxes';
import { cleanText } from './text.js';

export const MAX_VALUE_CHARS = 2000;
export const MAX_ITEM_CHARS = 128;
export const MAX_ITEMS = 200;
/** Read past the limits above, so a value over one can be told. */
const READ_VALUE_CHARS = MAX_VALUE_CHARS * 2;
const READ_ITEM_CHARS = MAX_ITEM_CHARS * 2;
const READ_ITEMS = MAX_ITEMS + 1;
const MAX_DEPTH = 32;
const MAX_PROPERTIES = 2000;
/** The parser spells a namespace out for each attribute that is in it. */
const MAX_ATTRIBUTES = 2000;
const MAX_NAMESPACE_CHARS = 250;

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XML = 'http://www.w3.org/XML/1998/namespace';

export const XMP_NS = {
    dc: 'http://purl.org/dc/elements/1.1/',
    xmp: 'http://ns.adobe.com/xap/1.0/',
    xmpRights: 'http://ns.adobe.com/xap/1.0/rights/',
    xmpNote: 'http://ns.adobe.com/xmp/note/',
    photoshop: 'http://ns.adobe.com/photoshop/1.0/',
    exif: 'http://ns.adobe.com/exif/1.0/',
    tiff: 'http://ns.adobe.com/tiff/1.0/',
} as const;

export interface XmpProperty {
    uri: string;
    name: string;
    /** Up to twice as long as is kept, so callers cut it or leave it out. */
    value: string | string[];
}

/**
 * The simple and list-valued properties of an XMP packet. Structures are left
 * out; of language alternatives the default one is taken. Throws when the
 * packet isn't well-formed XML, has a DOCTYPE, or is past a limit on nesting,
 * attributes or namespaces.
 */
export const readXmp = (packet: Buffer): XmpProperty[] => {
    const properties: XmpProperty[] = [];
    // `skip` covers structures and anything that isn't RDF.
    type Kind = 'outside' | 'rdf' | 'node' | 'property' | 'list' | 'item';
    const stack: Array<Kind | 'skip'> = [];
    let property: {
        uri: string;
        name: string;
        text: string;
        list: 'Bag' | 'Seq' | 'Alt' | null;
        items: Array<{ text: string; lang: string }>;
        structured: boolean;
    } | null = null;
    let item: { text: string; lang: string; structured: boolean } | null = null;

    const store = (
        { uri, name }: { uri: string; name: string },
        value: string | string[],
    ) => {
        if (value.length === 0 || properties.length >= MAX_PROPERTIES) return;
        properties.push({ uri, name, value });
    };
    const append = (text: string) => {
        const target = item ?? (property?.list ? null : property);
        if (target && target.text.length < READ_VALUE_CHARS) {
            target.text += text.slice(0, READ_VALUE_CHARS);
        }
    };

    const parser = new SaxesParser({ xmlns: true, position: false });
    parser.on('error', (err) => {
        throw err;
    });
    parser.on('doctype', () => {
        throw new Error('XMP packet has a DOCTYPE');
    });
    let attributeCount = 0;
    parser.on('attribute', (attribute) => {
        attributeCount += 1;
        if (attributeCount > MAX_ATTRIBUTES) {
            throw new Error('XMP has too many attributes on an element');
        }
        if (
            isXmlns(attribute) &&
            attribute.value.length > MAX_NAMESPACE_CHARS
        ) {
            throw new Error('XMP has a namespace that is too long');
        }
    });
    parser.on('text', append);
    parser.on('cdata', append);
    parser.on('opentag', (tag) => {
        attributeCount = 0;
        if (stack.length >= MAX_DEPTH) throw new Error('XMP nests too deep');
        const attributes = Object.values(tag.attributes);
        const rdf = (name: string) =>
            attributes.find((a) => a.uri === RDF && a.local === name)?.value;
        // `rdf:` and `xml:` attributes qualify an element; others are values.
        const values = attributes.filter(
            (a) => a.uri && a.uri !== RDF && a.uri !== XML && !isXmlns(a),
        );
        const isRdf = (...names: string[]) =>
            tag.uri === RDF && names.includes(tag.local);

        switch (stack.at(-1) ?? 'outside') {
            case 'outside':
                stack.push(isRdf('RDF') ? 'rdf' : 'outside');
                return;
            case 'rdf':
                if (!isRdf('Description')) break;
                for (const { uri, local, value } of values) {
                    store(
                        { uri, name: local },
                        cleanText(value, READ_VALUE_CHARS),
                    );
                }
                stack.push('node');
                return;
            case 'node':
                if (!tag.uri) break;
                property = {
                    uri: tag.uri,
                    name: tag.local,
                    text: rdf('resource') ?? '',
                    list: null,
                    items: [],
                    structured:
                        values.length > 0 || rdf('parseType') !== undefined,
                };
                stack.push('property');
                return;
            case 'property':
                if (property && !property.list && isRdf('Bag', 'Seq', 'Alt')) {
                    property.list = tag.local as 'Bag' | 'Seq' | 'Alt';
                    stack.push('list');
                    return;
                }
                if (property) property.structured = true;
                break;
            case 'list':
                if (!isRdf('li')) break;
                item = {
                    text: rdf('resource') ?? '',
                    lang:
                        attributes.find(
                            (a) => a.uri === XML && a.local === 'lang',
                        )?.value ?? '',
                    structured:
                        values.length > 0 || rdf('parseType') !== undefined,
                };
                stack.push('item');
                return;
            case 'item':
                if (item) item.structured = true;
                break;
        }
        stack.push('skip');
    });
    parser.on('closetag', () => {
        const kind = stack.pop();
        if (kind === 'item' && item) {
            if (
                !item.structured &&
                property &&
                property.items.length < READ_ITEMS
            ) {
                property.items.push(item);
            }
            item = null;
        } else if (kind === 'property' && property) {
            const { list, items, text, structured } = property;
            if (!structured) store(property, propertyValue(list, items, text));
            property = null;
        }
    });

    parser.write(withoutPadding(packet).toString('utf8')).close();
    return properties;
};

/** Some writers pad or terminate the packet with NULs. */
const withoutPadding = (packet: Buffer): Buffer => {
    let start = 0;
    let end = packet.length;
    while (start < end && packet[start] === 0) start++;
    while (end > start && packet[end - 1] === 0) end--;
    return packet.subarray(start, end);
};

const isXmlns = (attribute: { prefix: string; name: string }) =>
    attribute.prefix === 'xmlns' || attribute.name === 'xmlns';

const propertyValue = (
    list: 'Bag' | 'Seq' | 'Alt' | null,
    items: Array<{ text: string; lang: string }>,
    text: string,
): string | string[] => {
    if (list === null) return cleanText(text, READ_VALUE_CHARS);
    if (list === 'Alt') {
        const chosen =
            items.find((entry) => entry.lang.toLowerCase() === 'x-default') ??
            items[0];
        return cleanText(chosen?.text ?? '', READ_VALUE_CHARS);
    }
    return items
        .map((entry) => cleanText(entry.text, READ_ITEM_CHARS))
        .filter(Boolean);
};
