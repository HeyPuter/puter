const NAMED_ANYWHERE =
    /gps|latitude|longt?itude|coordinate(?!d)|geo(hash|tag|point|location)/i;
/** Only as words of their own: not the start of `Latest` or `Longest`. */
const SHORT_WORDS = new Set([
    'lat',
    'lon',
    'lng',
    'latlon',
    'latlng',
    'latlong',
]);

/** `48.4634, -123.3117`, with or without `geo:` before it. */
const DECIMAL_PAIR =
    /^\s*(geo:)?\s*[-+]?\d{1,3}\.\d{3,}\s*[,; ]\s*[-+]?\d{1,3}\.\d{3,}/i;
/** `48,27.804N`, as XMP writes it. */
const XMP_DEGREES = /^\s*\d{1,3},\d{1,2}(\.\d+)?(,\d{1,2}(\.\d+)?)?[NSEW]\b/i;
/** `48°27'48"N` or `48.4634° N`. */
const DEGREES = /^\s*\d{1,3}(\.\d+)?\s*°\s*(\d[\d.\s'’′"”″]*)?[NSEW]\b/i;

/**
 * Whether a property says where a photo was taken to the metre. Those belong in
 * `gps` alone, which is never shown or searched, whoever wrote them.
 */
export const isPosition = (name: string, value: string | string[]): boolean => {
    if (NAMED_ANYWHERE.test(name)) return true;
    const words = name
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z]+/);
    if (words.some((word) => SHORT_WORDS.has(word))) return true;
    if (words.length === 1 && words[0] === 'long') return true;
    return [value].flat().some((text) => {
        // The forms would go over a long run of spaces many times.
        const short = text.replace(/\s+/g, ' ');
        return [DECIMAL_PAIR, XMP_DEGREES, DEGREES].some((form) =>
            form.test(short),
        );
    });
};
