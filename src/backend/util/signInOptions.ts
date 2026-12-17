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

/**
 * Which sign-in an email address has to use, asked before a form shows its
 * password fields. Core holds no such rules: an extension answers, and with
 * none installed every address may use a password.
 */
import type { EventClient } from '../clients/event/EventClient';
import type { EventMap, EventMetadata } from '../clients/event/types';
import { isWellFormedEmail } from './email.js';

export type SignInOptions = Pick<EventMap['puter.signin.options'], 'sso'>;

const NO_OPTIONS: SignInOptions = { sso: null };

/**
 * Asks listeners about the address's domain. Only the domain reaches them, so
 * the answer can't tell whether an account exists. A listener that throws
 * counts as no opinion.
 */
export async function lookUpSignInOptions(
    events: EventClient | undefined,
    email: unknown,
): Promise<SignInOptions> {
    if (!isWellFormedEmail(email)) return NO_OPTIONS;
    const event: EventMap['puter.signin.options'] = {
        domain: email.slice(email.lastIndexOf('@') + 1).toLowerCase(),
        sso: null,
    };
    const meta: EventMetadata = {};
    try {
        await events?.emitAndWait('puter.signin.options', event, meta);
    } catch (e) {
        console.warn('[signin] options hook failed:', e);
        return NO_OPTIONS;
    }
    const sso = event.sso;
    if (
        meta.listener_failed ||
        !sso ||
        typeof sso.provider !== 'string' ||
        !sso.provider
    )
        return NO_OPTIONS;
    return {
        sso: {
            provider: sso.provider,
            label: typeof sso.label === 'string' ? sso.label : sso.provider,
            required: sso.required === true,
        },
    };
}
