/**
 * A request the browser still sends after the page unloads, and that never
 * opens a sign-in. Browsers refuse one whose body, with those of the others in
 * flight, is over 64 KB.
 *
 * @param {import('../index.js').Puter} puter
 * @param {string} method
 * @param {string} route
 * @param {{ body?: unknown, authToken?: string, signal?: AbortSignal }} [options]
 *   `authToken` is sent instead of the live one.
 * @returns {Promise<Response>}
 */
export function sendKeepalive (puter, method, route, { body, authToken, signal } = {}) {
    const token = authToken ?? puter.authToken;
    return fetch(`${puter.APIOrigin}${route}`, {
        method,
        keepalive: true,
        credentials: 'include',
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        ...(signal ? { signal } : {}),
    });
}
