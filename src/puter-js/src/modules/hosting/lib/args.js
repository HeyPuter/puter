// Shared argument-shape helpers for the puter.hosting methods.

// A subdomain may be passed either bare (`example`) or as a full hosted host
// (`example.puter.site` / `example.puter.com`); the latter is accepted so
// copy-pasting a site URL's host just works during development. The label
// follows the backend's rule; the backend trims and lowercases it.
const SUBDOMAIN_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.puter\.(site|com)$/i;

/**
 * Returns just the subdomain label, stripping a trailing `.puter.site` /
 * `.puter.com` when the value is a full hosted host. Non-string or unrelated
 * values pass through unchanged.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export const normalizeSubdomain = (value) => {
    if ( typeof value !== 'string' ) return value;
    const host = value.trim();
    return SUBDOMAIN_HOST.test(host) ? host.split('.')[0] : value;
};
