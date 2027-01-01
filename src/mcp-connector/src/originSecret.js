/** Carries `ORIGIN_SECRET` from the proxy in front of this worker. */
const ORIGIN_SECRET_HEADER = 'x-origin-secret';

// Public, and clients may have saved their URL on the worker's own address.
const OPEN_PATH_PREFIX = '/.well-known/';

/**
 * Whether the request may be served. With `ORIGIN_SECRET` set, it has to carry
 * the same value in `x-origin-secret`, except for the discovery documents.
 *
 * @param {Request} request
 * @returns {boolean}
 */
export function passesOriginSecret(request) {
    const secret = globalThis.ORIGIN_SECRET;
    if (!secret) return true;
    if (new URL(request.url).pathname.startsWith(OPEN_PATH_PREFIX)) return true;

    const given = request.headers.get(ORIGIN_SECRET_HEADER) ?? '';
    // Compares every character, so the time taken doesn't depend on the match.
    let diff = given.length ^ secret.length;
    for (let i = 0; i < secret.length; i += 1) {
        diff |= secret.charCodeAt(i) ^ given.charCodeAt(i);
    }
    return diff === 0;
}
