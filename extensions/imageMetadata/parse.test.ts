import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readImageBlocks } from './containers.ts';
import { FileRanges } from './fileRanges.ts';
import { toEmbeddedMetadata } from './parse.ts';

const fixture = (name: string): Buffer =>
    readFileSync(new URL(`./testFixtures/${name}`, import.meta.url));

const ACME = 'https://acme.example/ns/photo/1.0/';

const parse = (bytes: Buffer) => {
    const blocks = readImageBlocks(FileRanges.whole(bytes));
    return blocks && toEmbeddedMetadata(blocks);
};

const read = (bytes: Buffer) => {
    const parsed = parse(bytes);
    if (!parsed) throw new Error('not recognised as an image');
    return parsed;
};

const segment = (marker: number, body: Buffer): Buffer => {
    const head = Buffer.alloc(4);
    head.writeUInt16BE(marker, 0);
    head.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([head, body]);
};

const app1 = (header: string, body: Buffer): Buffer =>
    segment(0xffe1, Buffer.concat([Buffer.from(header, 'latin1'), body]));

const plain = fixture('plain.jpg');
/** Every fixture's, and all an image without metadata has. */
const SIZE = { width: 48, height: 32 };

/** Plain.jpg with `segments` added at the front. */
const jpegWith = (...segments: Buffer[]): Buffer =>
    Buffer.concat([plain.subarray(0, 2), ...segments, plain.subarray(2)]);

const rdf = (inner: string): string =>
    `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${inner}</rdf:RDF></x:xmpmeta>`;

const jpegWithXmp = (packet: string): Buffer =>
    jpegWith(app1('http://ns.adobe.com/xap/1.0/\0', Buffer.from(packet)));

const readXmpOf = (inner: string) => read(jpegWithXmp(rdf(inner))).embedded;

const pngChunk = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body, Buffer.alloc(4)]);
};

/** A PNG header and one text chunk holding an XMP packet. */
const pngWith = (
    type: string,
    flags: string,
    text: string | Buffer,
): Buffer => {
    const headerEnd = 8 + 25;
    return Buffer.concat([
        fixture('xmp-elements.png').subarray(0, headerEnd),
        pngChunk(
            type,
            Buffer.concat([
                Buffer.from(`XML:com.adobe.xmp\0${flags}`, 'latin1'),
                Buffer.from(text as Buffer),
            ]),
        ),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
};

describe('reading what other software embedded', () => {
    it('prefers XMP, then IPTC, then EXIF, field by field', () => {
        const { embedded, problems } = read(fixture('all-blocks.jpg'));
        expect(problems).toEqual([]);
        expect(embedded.fields).toEqual({
            title: 'Harvest fair, Montréal',
            description:
                'Opening day at the SENĆOŦEN and lək̓ʷəŋən language tent.',
            tags: ['fair', 'autumn', 'Montréal', 'SENĆOŦEN', 'lək̓ʷəŋən'],
            creator: 'Zoë Tremblay',
            credit: 'Acme Photo Desk',
            copyright: '© 2024 Acme',
            city: 'Montréal',
            region: 'Québec',
            country: 'Canada',
            // The day as written, not converted to UTC.
            dateTaken: '2024-09-21',
            camera: 'Canon EOS R5',
            width: 48,
            height: 32,
            // From a namespace of the file's own.
            department: 'Library & Archives',
            assetId: 'AC-0001',
        });
    });

    it('puts positions in gps and nowhere else', () => {
        const { embedded } = read(fixture('all-blocks.jpg'));
        expect(embedded.gps).toEqual({
            latitude: 45.50884,
            longitude: -73.58781,
        });
        const { gps: _gps, ...rest } = embedded;
        expect(JSON.stringify(rest)).not.toMatch(/gps|45[.,]|73[.,]/i);
    });

    it('takes a position from XMP when EXIF has none, whatever namespace repeats it', () => {
        const embedded = readXmpOf(
            `<rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:drone="http://drone.example/1.0/"
                exif:GPSLatitude="48,27.8040N" exif:GPSLongitude="123,18,42W"
                drone:GpsLatitude="+48.4634" drone:RelativeAltitude="+30.0"/>`,
        );
        expect(embedded.gps).toEqual({
            latitude: 48.4634,
            longitude: -123.3116667,
        });
        expect(embedded.fields).toEqual({
            ...SIZE,
            relativeAltitude: '+30.0',
        });
    });

    it('reads IPTC written before UTF-8', () => {
        const { fields } = read(fixture('iptc-latin1.jpg')).embedded;
        expect(fields).toMatchObject({
            title: 'Marché de Montréal',
            description: 'Un café à la fête',
            tags: ['marché', 'fête'],
            creator: 'Zoë Tremblay, Ana Ruiz',
            copyright: '© Acme',
            dateTaken: '2024-09-21',
        });
    });

    it('reads EXIF alone, with the size as shown', () => {
        const { embedded } = read(fixture('exif-only.jpg'));
        expect(embedded.fields).toEqual({
            description: 'Harbour at dusk',
            camera: 'NIKON D850',
            creator: 'Ana Ruiz',
            copyright: '2019 Acme',
            dateTaken: '2019-02-03',
            // Turned a quarter: 48x32 as stored.
            width: 32,
            height: 48,
        });
        expect(embedded.gps).toEqual({
            latitude: -33.8583333,
            longitude: 151.21,
        });
    });

    it('reads a PNG that spells properties as elements', () => {
        const { embedded } = read(fixture('xmp-elements.png'));
        expect(embedded.fields).toMatchObject({
            title: 'Harvest fair, Montréal',
            tags: ['png', 'fair'],
            ...SIZE,
            department: 'Events',
        });
    });

    it('reads a WebP', () => {
        const { embedded } = read(fixture('xmp-exif.webp'));
        expect(embedded.fields).toEqual({
            title: 'WebP title',
            tags: ['webp'],
            camera: 'FUJIFILM X-T5',
            dateTaken: '2023-06-01',
            ...SIZE,
            department: 'Studio',
        });
    });

    it('reads a TIFF', () => {
        const { embedded } = read(fixture('tagged.tif'));
        expect(embedded.fields).toEqual({
            title: 'TIFF title',
            tags: ['scan'],
            credit: 'Acme Photo Desk',
            city: 'Valencia',
            camera: 'Flatbed 9000',
            // XMP's day; EXIF has when it was scanned.
            dateTaken: '1968-07-04',
            ...SIZE,
            assetId: 'AC-0003',
        });
    });

    it('finds only the size in an image with no metadata', () => {
        expect(read(plain).embedded).toEqual({ fields: SIZE });
    });

    it('answers null for anything else', () => {
        for (const bytes of [
            Buffer.alloc(0),
            Buffer.from('GIF89a and some more bytes'),
            Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
            Buffer.from('plain text that is long enough'),
        ]) {
            expect(parse(bytes)).toBeNull();
        }
    });
});

describe('XMP forms', () => {
    it('reads sequences, bags, alternatives, CDATA and resources', () => {
        const embedded = readXmpOf(`
            <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">
              <dc:title><rdf:Alt>
                <rdf:li xml:lang="fr">Bonjour</rdf:li>
                <rdf:li xml:lang="x-default">Hello</rdf:li>
              </rdf:Alt></dc:title>
              <dc:creator><rdf:Seq><rdf:li>A</rdf:li><rdf:li>B</rdf:li></rdf:Seq></dc:creator>
            </rdf:Description>
            <rdf:Description xmlns:acme="${ACME}">
              <acme:Note><![CDATA[a < b]]></acme:Note>
              <acme:Page rdf:resource="https://acme.example/1"/>
              <acme:Empty/>
              <acme:Rooms><rdf:Bag><rdf:li>1</rdf:li><rdf:li/><rdf:li>2</rdf:li></rdf:Bag></acme:Rooms>
            </rdf:Description>`);
        expect(embedded.fields).toEqual({
            ...SIZE,
            title: 'Hello',
            creator: 'A, B',
            note: 'a < b',
            page: 'https://acme.example/1',
            rooms: ['1', '2'],
        });
    });

    it('leaves out structures without losing their neighbours', () => {
        const { fields } = readXmpOf(`
            <rdf:Description xmlns:acme="${ACME}">
              <acme:Contact rdf:parseType="Resource"><acme:Phone>1</acme:Phone></acme:Contact>
              <acme:Place acme:Room="2"/>
              <acme:People><rdf:Bag>
                <rdf:li rdf:parseType="Resource"><acme:Name>x</acme:Name></rdf:li>
                <rdf:li>kept</rdf:li>
              </rdf:Bag></acme:People>
              <acme:After>yes</acme:After>
            </rdf:Description>`);
        expect(fields).toEqual({ ...SIZE, people: ['kept'], after: 'yes' });
    });

    it('joins XMP continued in extension segments', () => {
        const guid = '0123456789ABCDEF0123456789ABCDEF';
        const rest = Buffer.from(
            rdf(
                `<rdf:Description xmlns:acme="${ACME}" acme:Unit="far" acme:Main="ignored"/>`,
            ),
        );
        const part = (offset: number, bytes: Buffer) => {
            const head = Buffer.alloc(40);
            head.write(guid, 0, 'latin1');
            head.writeUInt32BE(rest.length, 32);
            head.writeUInt32BE(offset, 36);
            return app1(
                'http://ns.adobe.com/xmp/extension/\0',
                Buffer.concat([head, bytes]),
            );
        };
        const main = rdf(
            `<rdf:Description xmlns:acme="${ACME}" xmlns:xmpNote="http://ns.adobe.com/xmp/note/" xmpNote:HasExtendedXMP="${guid}" acme:Main="here"/>`,
        );
        const { fields } = read(
            jpegWith(
                app1('http://ns.adobe.com/xap/1.0/\0', Buffer.from(main)),
                part(50, rest.subarray(50)),
                part(0, rest.subarray(0, 50)),
            ),
        ).embedded;
        expect(fields).toEqual({ ...SIZE, main: 'here', unit: 'far' });
    });

    it.each([
        ['2024-02-30', undefined],
        ['2024', undefined],
        ['2024-05', undefined],
        ['0000:00:00 00:00:00', undefined],
        ['2024-02-29T23:59:59-08:00', '2024-02-29'],
        ['1903-05-06', '1903-05-06'],
    ])('reads the date %s as %s', (written, expected) => {
        const { fields } = readXmpOf(
            `<rdf:Description xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" photoshop:DateCreated="${written}"/>`,
        );
        expect(fields.dateTaken).toBe(expected);
    });
});

describe("a file's own properties", () => {
    const own = (properties: string, more = '') =>
        readXmpOf(
            `<rdf:Description xmlns:acme="${ACME}">${properties}</rdf:Description>${more}`,
        ).fields;

    it('are fields under their own names, as text or a list', () => {
        expect(
            own(`<acme:Department>Biology</acme:Department>
                <acme:AssetId>0042</acme:AssetId>
                <acme:cleared>True</acme:cleared>
                <acme:Sites><rdf:Bag><rdf:li>North</rdf:li></rdf:Bag></acme:Sites>`),
        ).toEqual({
            ...SIZE,
            department: 'Biology',
            assetId: '0042',
            cleared: 'True',
            sites: ['North'],
        });
    });

    it('give way to standard fields and to the first of a name', () => {
        expect(
            own(
                `<acme:Title>Ours</acme:Title><acme:City>Bergen</acme:City>
                <acme:Width>9000</acme:Width><acme:Unit>one</acme:Unit>`,
                `<rdf:Description xmlns:o="https://other.example/ns/" o:Unit="two" o:unit="three"/>
                <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">
                  <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Theirs</rdf:li></rdf:Alt></dc:title>
                </rdf:Description>`,
            ),
        ).toEqual({ ...SIZE, title: 'Theirs', city: 'Bergen', unit: 'one' });
    });

    it('are left out when too long, never cut', () => {
        const items = (count: number, item = 'x') =>
            `<rdf:Bag>${`<rdf:li>${item}</rdf:li>`.repeat(count)}</rdf:Bag>`;
        const fields = own(`
            <acme:Fits>${'x'.repeat(2000)}</acme:Fits>
            <acme:Long>${'x'.repeat(2001)}</acme:Long>
            <acme:Huge>${'x'.repeat(30_000)}</acme:Huge>
            <acme:List>${items(200)}</acme:List>
            <acme:Many>${items(201)}</acme:Many>
            <acme:Wide>${items(1, 'x'.repeat(129))}</acme:Wide>`);
        expect(Object.keys(fields)).toEqual([
            'width',
            'height',
            'fits',
            'list',
        ]);
    });

    it('never say where a photo was taken', () => {
        const named = [
            'GPSLatitude',
            'gps',
            'GpsLongtitude',
            'Latitude',
            'siteLongitude',
            'Lat',
            'SITE_LON',
            'shotLng2',
            'LatLong',
            'long',
            'Coordinates',
            'XCoordinate',
            'GeoTag',
            'geohash',
        ].map((name) => `<acme:${name}>1</acme:${name}>`);
        const valued = [
            '48.4634, -123.3117',
            '48.4634 -123.3117',
            'geo:48.4634,-123.3117;u=10',
            '48,27.804N',
            '48,27,48N',
            '48°27\'48"N 123°18\'42"W',
            '48.4634° N',
        ].map((value, i) => `<acme:Spot${i}>${value}</acme:Spot${i}>`);
        const listed = `<acme:Spots><rdf:Seq><rdf:li>dock</rdf:li><rdf:li>48.4634,-123.3117</rdf:li></rdf:Seq></acme:Spots>`;
        expect(own([...named, ...valued, listed].join(''))).toEqual(SIZE);
    });

    it('are kept when they only look a little like a position', () => {
        const kept = {
            template: 'A4',
            latest: 'yes',
            longCaption: 'Rows of seats',
            coordinator: 'Ana Ruiz',
            geography: 'Coast',
            view: '180° view from the north',
            price: '10.25, 12.50',
            edition: '3, 12',
        };
        expect(
            own(
                Object.entries(kept)
                    .map(
                        ([name, value]) =>
                            `<acme:${name}>${value}</acme:${name}>`,
                    )
                    .join(''),
            ),
        ).toEqual({ ...SIZE, ...kept });
    });

    it('cannot reach past the fields', () => {
        const fields = own(
            `<acme:__proto__><rdf:Bag><rdf:li>x</rdf:li></rdf:Bag></acme:__proto__>
            <acme:Constructor>x</acme:Constructor><acme:_hidden>x</acme:_hidden>`,
        );
        expect(Object.getPrototypeOf(fields)).toBe(Object.prototype);
        expect(Object.entries(fields)).toEqual([
            ...Object.entries(SIZE),
            ['constructor', 'x'],
        ]);
    });
});

describe('hostile files', () => {
    it('refuses a DOCTYPE and still reads the other blocks', () => {
        const packet = `<!DOCTYPE x [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]>${rdf(
            `<rdf:Description xmlns:acme="${ACME}"><acme:Note>&b;</acme:Note></rdf:Description>`,
        )}`;
        const iptc = fixture('iptc-latin1.jpg');
        const { embedded, problems } = read(
            Buffer.concat([
                iptc.subarray(0, 2),
                app1('http://ns.adobe.com/xap/1.0/\0', Buffer.from(packet)),
                iptc.subarray(2),
            ]),
        );
        expect(problems).toEqual(['xmp: XMP packet has a DOCTYPE']);
        expect(embedded.fields).not.toHaveProperty('note');
        expect(embedded.fields.title).toBe('Marché de Montréal');
    });

    it('refuses entities it does not know, and deep nesting', () => {
        for (const packet of [
            rdf(
                `<rdf:Description xmlns:acme="${ACME}"><acme:N>&boom;</acme:N></rdf:Description>`,
            ),
            `${'<a>'.repeat(5000)}${'</a>'.repeat(5000)}`,
            '<rdf:RDF',
        ]) {
            const { embedded, problems } = read(jpegWithXmp(packet));
            expect(problems).toHaveLength(1);
            expect(embedded.fields).toEqual(SIZE);
        }
    });

    it('cuts standard values and lists that are too long', () => {
        const packet = rdf(`
            <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">
              <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${'é'.repeat(3000)}</rdf:li></rdf:Alt></dc:title>
              <dc:subject><rdf:Bag>${Array.from({ length: 500 }, (_, i) => `<rdf:li>tag ${i} ${'t'.repeat(i ? 0 : 300)}</rdf:li>`).join('')}</rdf:Bag></dc:subject>
            </rdf:Description>`);
        const { fields } = read(pngWith('iTXt', '\0\0\0\0', packet)).embedded;
        expect(fields.title).toHaveLength(2000);
        expect(fields.tags).toHaveLength(200);
        expect((fields.tags as string[])[0]).toHaveLength(128);
    });

    it('does not inflate a compressed packet without end', () => {
        const bomb = deflateSync(Buffer.alloc(64 * 1024 * 1024));
        const before = process.memoryUsage().arrayBuffers;
        const parsed = read(pngWith('iTXt', '\x01\0\0\0', bomb));
        expect(parsed.embedded.fields).toEqual(SIZE);
        expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(
            32 * 1024 * 1024,
        );
    });

    it('reads just the first compressed packet', () => {
        const packet = (title: string) =>
            Buffer.concat([
                Buffer.from('XML:com.adobe.xmp\0\0', 'latin1'),
                deflateSync(
                    rdf(
                        `<rdf:Description xmlns:acme="${ACME}" acme:note="${title}"/>`,
                    ),
                ),
            ]);
        const png = (...bodies: Buffer[]) =>
            Buffer.concat([
                fixture('xmp-elements.png').subarray(0, 33),
                ...bodies.map((body) => pngChunk('zTXt', body)),
            ]);
        expect(
            read(png(packet('one'), packet('two'))).embedded.fields.note,
        ).toBe('one');
        const broken = packet('one').subarray(0, 40);
        expect(read(png(broken, packet('two'))).embedded.fields).toEqual(SIZE);
    });

    it('refuses more attributes or a longer namespace than anyone needs', () => {
        const attributes = (count: number) =>
            Array.from({ length: count }, (_, i) => `acme:p${i}="1"`).join(' ');
        const description = (namespace: string, count: number) =>
            rdf(
                `<rdf:Description xmlns:acme="${namespace}" ${attributes(count)}/>`,
            );
        expect(read(jpegWithXmp(description(ACME, 1500))).problems).toEqual([]);
        expect(read(jpegWithXmp(description(ACME, 2001))).problems).toEqual([
            'xmp: XMP has too many attributes on an element',
        ]);
        expect(
            read(jpegWithXmp(description(`${ACME}${'x'.repeat(250)}`, 1)))
                .problems,
        ).toEqual(['xmp: XMP has a namespace that is too long']);
    });

    it.each([
        ['NULs', `x${'\0'.repeat(128 * 1024)}y`],
        [
            'spaces in what looks like a position',
            rdf(
                `<rdf:Description xmlns:acme="${ACME}">${Array.from(
                    { length: 480 },
                    (_, i) =>
                        `<acme:p${i}>1.123${' '.repeat(1900)}x</acme:p${i}>`,
                ).join('')}</rdf:Description>`,
            ),
        ],
    ])('takes no longer over a long run of %s', (_what, packet) => {
        const started = performance.now();
        read(pngWith('iTXt', '\0\0\0\0', packet));
        expect(performance.now() - started).toBeLessThan(700);
    });

    it('survives damage anywhere in the file', () => {
        // Deterministic, so a failure can be repeated.
        let seed = 7;
        const random = (below: number) => {
            seed = (seed * 48271) % 2147483647;
            return seed % below;
        };
        for (const name of [
            'all-blocks.jpg',
            'exif-only.jpg',
            'xmp-elements.png',
            'xmp-exif.webp',
            'tagged.tif',
        ]) {
            const whole = fixture(name);
            for (let end = 0; end < whole.length; end += 3) {
                parse(whole.subarray(0, end));
            }
            for (let round = 0; round < 1500; round++) {
                const damaged = Buffer.from(whole);
                for (let i = 0; i < 1 + random(6); i++) {
                    damaged[random(damaged.length)] = random(256);
                }
                parse(damaged);
            }
        }
    });
});

describe('reading part of a file', () => {
    /** Loads `window` bytes at a time from wherever the parser is stuck. */
    const readSparsely = (bytes: Buffer, window: number) => {
        const file = new FileRanges(bytes.length);
        const load = (offset: number, length: number) =>
            file.add(offset, bytes.subarray(offset, offset + length));
        load(0, window);
        let loads = 1;
        let blocks = readImageBlocks(file);
        while (file.missing && loads < 20) {
            const { offset, length } = file.missing;
            load(offset, Math.max(window, length));
            loads++;
            blocks = readImageBlocks(file);
        }
        return { embedded: toEmbeddedMetadata(blocks!).embedded, loads };
    };

    it('skips over the pixels of a WebP to the metadata after them', () => {
        const webp = fixture('xmp-exif.webp');
        // Widen the image chunk, as if the picture were 5 MB.
        const at = webp.indexOf('VP8 ', 12, 'latin1');
        const length = webp.readUInt32LE(at + 4);
        const end = at + 8 + length + (length % 2);
        const pad = Buffer.alloc(5_000_000);
        const head = Buffer.from(webp.subarray(0, end));
        head.writeUInt32LE(end - at - 8 + pad.length, at + 4);
        const large = Buffer.concat([head, pad, webp.subarray(end)]);

        const { embedded, loads } = readSparsely(large, 64 * 1024);
        expect(embedded).toEqual(read(webp).embedded);
        expect(loads).toBe(2);
    });

    it('looks past the image data of a PNG only near its start', () => {
        const png = fixture('xmp-elements.png');
        const textAt = png.indexOf('zTXt', 0, 'latin1') - 4;
        const textEnd = textAt + 12 + png.readUInt32BE(textAt);
        const withPixels = (before: number, after = 0) =>
            readSparsely(
                Buffer.concat([
                    png.subarray(0, textAt),
                    pngChunk('IDAT', Buffer.alloc(before)),
                    png.subarray(textAt, textEnd),
                    pngChunk('IDAT', Buffer.alloc(after)),
                    pngChunk('IEND', Buffer.alloc(0)),
                ]),
                64 * 1024,
            );
        const { embedded } = read(png);
        expect(withPixels(600 * 1024).embedded).toEqual(embedded);
        expect(withPixels(600 * 1024, 2000 * 1024).embedded).toEqual(embedded);
        const late = withPixels(1100 * 1024);
        expect(late.embedded).toEqual({ fields: SIZE });
        expect(late.loads).toBe(1);
    });

    it.each([
        'all-blocks.jpg',
        'exif-only.jpg',
        'xmp-elements.png',
        'xmp-exif.webp',
        'tagged.tif',
    ])('finds the same in %s a piece at a time', (name) => {
        const bytes = fixture(name);
        const { embedded, loads } = readSparsely(bytes, 256);
        expect(embedded).toEqual(read(bytes).embedded);
        expect(loads).toBeGreaterThan(1);
    });
});
