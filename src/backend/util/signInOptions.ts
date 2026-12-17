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

import type { EventClient } from '../clients/event/EventClient';
import type { EventMap, EventMetadata } from '../clients/event/types';
import { withTimeout } from './concurrency.js';
import { isWellFormedEmail } from './email.js';

export type SignInOptions = Pick<EventMap['puter.signin.options'], 'sso'>;

const NO_OPTIONS: SignInOptions = { sso: null };
// Shorter than the form waits, so a slow listener still gets it an answer.
const HOOK_TIMEOUT_MS = 2000;

const isName = (value: unknown): value is string =>
    typeof value === 'string' && value.trim() !== '';

/**
 * Asks `puter.signin.options` about an address's domain. No listener, one that
 * throws or is slow, and an answer of the wrong shape all mean no options.
 */
export async function lookUpSignInOptions(
    events: EventClient | undefined,
    email: unknown,
): Promise<SignInOptions> {
    if (!events || !isWellFormedEmail(email)) return NO_OPTIONS;
    const event: EventMap['puter.signin.options'] = {
        domain: email.slice(email.lastIndexOf('@') + 1).toLowerCase(),
        sso: null,
    };
    const meta: EventMetadata = {};
    try {
        await withTimeout(
            events.emitAndWait('puter.signin.options', event, meta),
            HOOK_TIMEOUT_MS,
        );
    } catch (e) {
        console.warn('[signin] options hook failed:', e);
        return NO_OPTIONS;
    }
    // Copied now: a listener still running must not change the answer.
    const sso: unknown = event.sso;
    if (meta.listener_failed || sso === null) return NO_OPTIONS;
    const { provider, label, required } = sso as Record<string, unknown>;
    if (!isName(provider) || !isName(label) || typeof required !== 'boolean') {
        console.warn('[signin] options hook gave a malformed answer');
        return NO_OPTIONS;
    }
    return { sso: { provider, label, required } };
}
