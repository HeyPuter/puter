// Hosts of apps that Puter serves itself and that only ever run against this
// build's API. code.puter.com isn't one: self-hosted installs launch it too.
const DEFAULT_API_ONLY_HOSTS = new Set([
    'ai.puter.com',
    'cathode.puter.site',
    'claude-code.puter.site',
    'console.puter.com',
    'terminal.puter.com',
]);

/**
 * Whether a page on `hostname` ignores an API origin named by its launch URL.
 *
 * @param {string | undefined} hostname
 * @returns {boolean}
 */
export const usesDefaultAPIOnly = (hostname) =>
    DEFAULT_API_ONLY_HOSTS.has((hostname ?? '').replace(/\.$/, ''));

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean} False when either isn't a URL.
 */
export const isSameOrigin = (a, b) => {
    try {
        return new URL(a).origin === new URL(b).origin;
    } catch {
        return false;
    }
};
