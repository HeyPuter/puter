import { describe, expect, it } from 'vitest';
import { STANDARD_FIELDS } from '../../src/backend/services/fileMetadata/standardFields.ts';
import { toEmbeddedMetadata } from './parse.ts';
import { isStandardNamespace } from './standardNamespaces.ts';

const NAMESPACES: Record<string, string> = {
    dc: 'http://purl.org/dc/elements/1.1/',
    dcterms: 'http://purl.org/dc/terms/',
    xmp: 'http://ns.adobe.com/xap/1.0/',
    xmpMM: 'http://ns.adobe.com/xap/1.0/mm/',
    xmpRights: 'http://ns.adobe.com/xap/1.0/rights/',
    xmpDM: 'http://ns.adobe.com/xmp/1.0/DynamicMedia/',
    stEvt: 'http://ns.adobe.com/xap/1.0/sType/ResourceEvent#',
    stRef: 'http://ns.adobe.com/xap/1.0/sType/ResourceRef#',
    stArea: 'http://ns.adobe.com/xmp/sType/Area#',
    tiff: 'http://ns.adobe.com/tiff/1.0/',
    exif: 'http://ns.adobe.com/exif/1.0/',
    exifEX: 'http://cipa.jp/exif/1.0/',
    aux: 'http://ns.adobe.com/exif/1.0/aux/',
    photoshop: 'http://ns.adobe.com/photoshop/1.0/',
    crs: 'http://ns.adobe.com/camera-raw-settings/1.0/',
    lr: 'http://ns.adobe.com/lightroom/1.0/',
    hdrgm: 'http://ns.adobe.com/hdr-gain-map/1.0/',
    Iptc4xmpCore: 'http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/',
    Iptc4xmpExt: 'http://iptc.org/std/Iptc4xmpExt/2008-02-29/',
    plus: 'http://ns.useplus.org/ldf/xmp/1.0/',
    'mwg-rs': 'http://www.metadataworkinggroup.com/schemas/regions/',
    photomechanic: 'http://ns.camerabits.com/photomechanic/1.0/',
    mediapro: 'http://ns.iview-multimedia.com/mediapro/1.0/',
    expressionmedia: 'http://ns.microsoft.com/expressionmedia/1.0/',
    MicrosoftPhoto: 'http://ns.microsoft.com/photo/1.0/',
    digiKam: 'http://www.digikam.org/ns/1.0/',
    acdsee: 'http://ns.acdsee.com/iptc/1.0/',
    HDRGainMap: 'http://ns.apple.com/HDRGainMap/1.0/',
    apdi: 'http://ns.apple.com/pixeldatainfo/1.0/',
    GCamera: 'http://ns.google.com/photos/1.0/camera/',
    Container: 'http://ns.google.com/photos/1.0/container/',
    Item: 'http://ns.google.com/photos/1.0/container/item/',
    GPano: 'http://ns.google.com/photos/1.0/panorama/',
    MiCamera: 'http://ns.xiaomi.com/photos/1.0/camera/',
    OpCamera: 'http://ns.oplus.com/photos/1.0/camera/',
    sdc: 'http://ns.nikon.com/sdc/1.0/',
    ast: 'http://ns.nikon.com/asteroid/1.0/',
    nine: 'http://ns.nikon.com/nine/1.0/',
    'drone-dji': 'http://www.dji.com/drone-dji/1.0/',
    Camera: 'http://pix4d.com/camera/1.0/',
    acme: 'https://acme.example/ns/photo/1.0/',
};

/** An XMP packet with `attributes` and `elements`, declaring what they use. */
const packet = (attributes: Record<string, string>, elements = ''): Buffer => {
    const attributeText = Object.entries(attributes)
        .map(([name, value]) => `${name}="${value}"`)
        .join('\n');
    const used = Object.entries(NAMESPACES).filter(([prefix]) =>
        `${attributeText} ${elements}`.includes(`${prefix}:`),
    );
    return Buffer.from(`<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
        <x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 7.0-c000">
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
        <rdf:Description rdf:about=""
        ${used.map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`).join('\n')}
        ${attributeText}>${elements}</rdf:Description></rdf:RDF></x:xmpmeta>
        <?xpacket end="w"?>`);
};
const bag = (name: string, ...items: string[]) =>
    `<${name}><rdf:Bag>${items.map((item) => `<rdf:li>${item}</rdf:li>`).join('')}</rdf:Bag></${name}>`;
const alt = (name: string, text: string) =>
    `<${name}><rdf:Alt><rdf:li xml:lang="x-default">${text}</rdf:li></rdf:Alt></${name}>`;

/** What these programs and devices write, short of the picture settings. */
const ORDINARY: Record<string, Buffer> = {
    'Lightroom Classic': packet(
        {
            'tiff:Make': 'Canon',
            'tiff:Model': 'Canon EOS R5',
            'exif:DateTimeOriginal': '2024-09-21T10:11:12',
            'exifEX:LensModel': 'RF24-70mm F2.8 L IS USM',
            'aux:SerialNumber': '012345678901',
            'aux:Lens': 'RF24-70mm F2.8 L IS USM',
            'aux:ImageNumber': '4711',
            'xmp:CreatorTool': 'Adobe Photoshop Lightroom Classic 13.0',
            'xmp:Rating': '4',
            'xmp:Label': 'Red',
            'photoshop:DateCreated': '2024-09-21T10:11:12',
            'xmpMM:DocumentID': 'xmp.did:4a1c',
            'xmpMM:OriginalDocumentID': 'A1B2C3',
            'crs:Version': '16.0',
            'crs:WhiteBalance': 'As Shown',
            'crs:Exposure2012': '+0.35',
            'crs:HasSettings': 'True',
            'crs:LensProfileName': 'Adobe (Canon RF 24-70mm F2.8 L IS USM)',
        },
        `${bag('dc:subject', 'fair')}
        ${bag('lr:hierarchicalSubject', 'events|fair')}
        ${bag('lr:weightedFlatSubject', 'fair')}
        <xmpMM:History><rdf:Seq><rdf:li stEvt:action="saved" stEvt:when="2024-09-22T09:00:00"/></rdf:Seq></xmpMM:History>
        <crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>255, 255</rdf:li></rdf:Seq></crs:ToneCurvePV2012>`,
    ),
    Photoshop: packet(
        {
            'xmp:CreatorTool': 'Adobe Photoshop 25.0 (Macintosh)',
            'xmp:MetadataDate': '2024-09-22T09:00:00-04:00',
            'photoshop:ColorMode': '3',
            'photoshop:ICCProfile': 'sRGB IEC61966-2.1',
            'photoshop:LegacyIPTCDigest': '0D1E',
            'photoshop:Instructions': 'Crop from the left',
            'photoshop:Urgency': '5',
            'xmpMM:InstanceID': 'xmp.iid:77',
            'xmpDM:pick': '1',
        },
        `${bag('photoshop:DocumentAncestors', 'xmp.did:1', 'xmp.did:2')}
        <xmpMM:DerivedFrom stRef:instanceID="xmp.iid:1" stRef:documentID="xmp.did:1"/>`,
    ),
    Bridge: packet(
        {
            'xmp:Rating': '3',
            'xmp:Label': 'Approved',
            'Iptc4xmpCore:CountryCode': 'CA',
            'Iptc4xmpCore:IntellectualGenre': 'Feature',
            'photoshop:AuthorsPosition': 'Staff',
            'photoshop:CaptionWriter': 'ZT',
            'xmpRights:Marked': 'True',
            'xmpRights:WebStatement': 'https://acme.example/terms',
        },
        `${alt('xmpRights:UsageTerms', 'Editorial use')}
        <Iptc4xmpCore:CreatorContactInfo Iptc4xmpCore:CiEmailWork="desk@acme.example"/>`,
    ),
    'Capture One': packet(
        {
            'xmp:Rating': '5',
            'xmp:Label': 'Green',
            'xmp:CreatorTool': 'Capture One 23 Macintosh',
            'photoshop:Urgency': '4',
            'photoshop:TransmissionReference': 'JOB-7',
            'Iptc4xmpCore:Location': 'Hall 2',
        },
        `${alt('dc:rights', '© Acme')}
        ${bag('lr:hierarchicalSubject', 'events|fair')}
        ${bag('Iptc4xmpCore:SubjectCode', '08003000')}
        ${bag('Iptc4xmpExt:PersonInImage', 'Ana Ruiz')}`,
    ),
    'Photo Mechanic': packet(
        {
            'photomechanic:Prefs': '0:0:4:001234',
            'photomechanic:PMVersion': 'PM6',
            'photomechanic:ColorClass': '0',
            'photomechanic:Tagged': 'False',
            'photomechanic:TimeCreated': '101112-0400',
            'photoshop:Category': 'SPO',
            'photoshop:SupplementalCategories': 'FIELD',
            'plus:ImageSupplierImageID': '77',
        },
        `${bag('Iptc4xmpExt:Event', 'Home opener')}
        ${bag('mediapro:Event', 'Home opener')}
        ${bag('expressionmedia:People', 'Ana Ruiz')}`,
    ),
    'other catalogues': packet(
        {
            'MicrosoftPhoto:Rating': '75',
            'MicrosoftPhoto:CameraSerialNumber': '123',
            'acdsee:tagged': 'False',
            'acdsee:rating': '3',
            'digiKam:PickLabel': '0',
            'digiKam:ColorLabel': '0',
        },
        `${bag('digiKam:TagsList', 'events/fair')}
        ${bag('MicrosoftPhoto:LastKeywordXMP', 'fair')}`,
    ),
    iPhone: packet(
        {
            'xmp:CreateDate': '2024-09-21T10:11:12',
            'xmp:CreatorTool': '17.6.1',
            'HDRGainMap:HDRGainMapVersion': '65536',
            'HDRGainMap:HDRGainMapHeadroom': '3.21',
            'apdi:AuxiliaryImageType':
                'urn:com:apple:photo:2020:aux:hdrgainmap',
        },
        `<mwg-rs:Regions rdf:parseType="Resource"><mwg-rs:RegionList><rdf:Seq>
        <rdf:li rdf:parseType="Resource"><mwg-rs:Type>Face</mwg-rs:Type><mwg-rs:Area stArea:x="0.5" stArea:y="0.4"/></rdf:li>
        </rdf:Seq></mwg-rs:RegionList></mwg-rs:Regions>`,
    ),
    'Android phone': packet(
        {
            'GCamera:MotionPhoto': '1',
            'GCamera:MotionPhotoVersion': '1',
            'GCamera:SpecialTypeID': 'com.google.android.apps.camera',
            'GCamera:HdrPlusMakernote': 'SERSUD'.repeat(900),
            'hdrgm:Version': '1.0',
            'GPano:UsePanoramaViewer': 'True',
            'MiCamera:XMPMeta': '&lt;?xml version=&apos;1.0&apos;?&gt;',
            'OpCamera:VideoLength': '2048',
        },
        `<Container:Directory><rdf:Seq><rdf:li rdf:parseType="Resource">
        <Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary"/>
        </rdf:li></rdf:Seq></Container:Directory>`,
    ),
    'Nikon camera': packet({
        'xmp:Rating': '0',
        'ast:MakerNoteVersion': '1.0',
        'ast:XMLPackets': 'AAEC',
        'sdc:RetouchVersion': '1.0',
        'nine:Version': '1.0',
        'nine:Trim': 'AAEC',
    }),
    drone: packet({
        'drone-dji:AbsoluteAltitude': '+96.42',
        'drone-dji:GimbalYawDegree': '-12.30',
        'drone-dji:GpsLatitude': '+48.4634',
        'drone-dji:FlightXSpeed': '+0.1',
        'drone-dji:DroneModel': 'M3E',
        'Camera:Yaw': '12.1',
        'Camera:CentralWavelength': '560',
    }),
};

const fieldsOf = (xmp: Buffer) => {
    const { embedded, problems } = toEmbeddedMetadata({ format: 'jpeg', xmp });
    expect(problems).toEqual([]);
    return embedded.fields;
};

describe('ordinary photos', () => {
    it.each(Object.entries(ORDINARY))(
        'from %s have standard fields only',
        (_from, xmp) => {
            const others = Object.keys(fieldsOf(xmp)).filter(
                (name) => !Object.hasOwn(STANDARD_FIELDS, name),
            );
            expect(others).toEqual([]);
        },
    );

    it('still give up what their owner added', () => {
        const xmp = ORDINARY['Lightroom Classic']!.toString().replace(
            '<rdf:Description rdf:about=""',
            `<rdf:Description xmlns:acme="${NAMESPACES.acme}" acme:Department="Events" rdf:about=""`,
        );
        expect(fieldsOf(Buffer.from(xmp))).toEqual({
            tags: ['fair'],
            dateTaken: '2024-09-21',
            camera: 'Canon EOS R5',
            department: 'Events',
        });
    });
});

it('tells namespaces apart by who owns their address', () => {
    for (const uri of [
        ...Object.entries(NAMESPACES).flatMap(([prefix, uri]) =>
            prefix === 'acme' ? [] : [uri],
        ),
        'http://ns.microsoft.com/photo/1.2/t/Region#',
        'HTTPS://NS.Adobe.com:443/something/9.0/',
        'adobe:ns:meta/',
        'http://ns.seal/2024/1.0/',
    ]) {
        expect([uri, isStandardNamespace(uri)]).toEqual([uri, true]);
    }
    for (const uri of [
        NAMESPACES.acme!,
        'https://purl.org/acme/photo/',
        'https://notadobe.com/ns/',
        'https://adobe.com.acme.example/ns/',
        'https://acme.example/adobe.com/',
        'urn:acme:photo',
        'acme',
        '',
    ]) {
        expect([uri, isStandardNamespace(uri)]).toEqual([uri, false]);
    }
});
