/**
 * Who owns the XMP namespaces that cameras, phones and photo software write, by
 * domain, so a new version or schema of theirs is covered too. Mostly the
 * tables of ExifTool (`XMP.pm`, `Google.pm`, `PhotoMechanic.pm`) and Exiv2
 * (`properties.cpp`), plus the makers' own domains.
 */
const STANDARD_DOMAINS: ReadonlySet<string> = new Set([
    // Standards bodies
    'aiim.org',
    'cipa.jp',
    'creativecommons.org',
    'iptc.org',
    'jcp.org',
    'metadataworkinggroup.com',
    'metadataworkinggroup.org',
    'npes.org',
    'ns.seal',
    'prismstandard.org',
    'tdwg.org',
    'useplus.org',
    'w3.org',
    // Photo software, libraries and agencies
    'acdsee.com',
    'adobe.com',
    'attribution.com',
    'camerabits.com',
    'captureone.com',
    'corel.com',
    'darktable.org',
    'darktable.sf.net',
    'day.com',
    'digikam.org',
    'dxo.com',
    'exiftool.ca',
    'exiftool.org',
    'extensis.com',
    'fastpictureviewer.com',
    'gettyimages.com',
    'gimp.org',
    'idimager.com',
    'inkscape.org',
    'iview-multimedia.com',
    'on1.com',
    'optimasc.com',
    'phaseone.com',
    'photools.com',
    'pixls.art',
    'rawtherapee.com',
    'serif.com',
    'skylum.com',
    'topazlabs.com',
    // Cameras, phones and drones
    'apple.com',
    'autelrobotics.com',
    'canon.com',
    'dji.com',
    'flir.com',
    'fujifilm.com',
    'google.com',
    'gopro.com',
    'hasselblad.com',
    'hihonor.com',
    'huawei.com',
    'insta360.com',
    'leiainc.com',
    'leica-camera.com',
    'micasense.com',
    'microsoft.com',
    'motorola.com',
    'nikon.com',
    'nokia.com',
    'olympus-global.com',
    'oneplus.com',
    'oplus.com',
    'oppo.com',
    'panasonic.com',
    'parrot.com',
    'pix4d.com',
    'ricoh.com',
    'samsung.com',
    'sensefly.com',
    'sigma-global.com',
    'skydio.com',
    'sony.com',
    'sony.net',
    'sonyericsson.com',
    'vivo.com',
    'xiaomi.com',
]);

/** Dublin Core. Anyone can have a namespace elsewhere on this domain. */
const DUBLIN_CORE = /^https?:\/\/purl\.org\/dc\//i;
/** Not addresses: Adobe's wrapper, and what Exiv2 calls its own schemas. */
const OTHER_STANDARD = /^(adobe:|http:\/\/www\.(audio|video)\/)/i;

/** Whether a namespace says how photos are made, and not what its owner does. */
export const isStandardNamespace = (uri: string): boolean => {
    if (DUBLIN_CORE.test(uri) || OTHER_STANDARD.test(uri)) return true;
    // No domain is longer.
    let host = /^https?:\/\/([^/?#:]{1,253})/i.exec(uri)?.[1]?.toLowerCase();
    while (host) {
        if (STANDARD_DOMAINS.has(host)) return true;
        const dot = host.indexOf('.');
        host = dot === -1 ? undefined : host.slice(dot + 1);
    }
    return false;
};
