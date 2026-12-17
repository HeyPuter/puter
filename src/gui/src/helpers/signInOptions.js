/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

// Which sign-in an email address has to use, asked before a form shows its
// password fields.

const LOOKUP_TIMEOUT_MS = 3000;

/**
 * @typedef {Object} SsoOption
 * @property {string} provider The provider's id, as the provider listing gives it.
 * @property {string} label The provider's name.
 * @property {boolean} required False when a password works for the address too.
 */

/**
 * The identity provider an address's organization signs in with, or null for
 * none. Undefined when the answer is unknown (offline, rate limited, too
 * slow); callers go on to the password then and let the sign-in decide.
 *
 * @param {string} email
 * @param {{ origin?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [opts]
 * @returns {Promise<SsoOption | null | undefined>}
 */
export async function lookUpSso (email, { origin = window.gui_origin, fetchImpl = fetch, timeoutMs = LOOKUP_TIMEOUT_MS } = {}) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
        const res = await fetchImpl(`${origin}/auth/sign-in-options`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email }),
            signal: abort.signal,
        });
        if ( ! res.ok ) return undefined;
        const sso = (await res.json())?.sso;
        if ( sso === null ) return null;
        if ( typeof sso?.provider !== 'string' || ! sso.provider || typeof sso.label !== 'string' || typeof sso.required !== 'boolean' ) return undefined;
        return { provider: sso.provider, label: sso.label || sso.provider, required: sso.required };
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}
