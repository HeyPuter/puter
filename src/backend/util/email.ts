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
 * Email normalization + block-list check. Stateless; every path that matches,
 * keys or blocks on an address uses these rules.
 *
 * CleanEmail('foo.bar+tag@gmail.com') === 'foobar@gmail.com'
 * isBlockedEmail('temp@mailinator.com', ['mailinator.com']) === true
 */

import { domainToASCII } from 'node:url';
import validator from 'validator';
import type { EventClient } from '../clients/event/EventClient';
import type {
    EmailNotifyKind,
    EmailNotifyValidateEvent,
} from '../clients/event/types';

type RuleName = 'dots_dont_matter' | 'remove_subaddressing';

interface Parts {
    local: string;
    domain: string;
}

const RULES: Record<RuleName, (p: Parts) => void> = {
    dots_dont_matter: (p) => {
        p.local = p.local.replace(/\./g, '');
    },
    remove_subaddressing: (p) => {
        p.local = p.local.split('+')[0];
    },
};

/** Rules each provider's semantics allow. Unlisted domains get none. */
const PROVIDERS: Record<string, { rules: RuleName[] }> = {
    gmail: { rules: ['dots_dont_matter', 'remove_subaddressing'] },
    // Dots are significant at Apple: `j.smith@` and `jsmith@` are two mailboxes.
    icloud: { rules: ['remove_subaddressing'] },
    outlook: { rules: ['remove_subaddressing'] },
    proton: { rules: ['remove_subaddressing'] },
    fastmail: { rules: ['remove_subaddressing'] },
    zoho: { rules: ['remove_subaddressing'] },
    yandex: { rules: ['remove_subaddressing'] },
    // Listed to record the finding: yahoo makes `+` significant, using `-`.
    yahoo: { rules: [] },
};

/** `brand.tld` for each whitespace-separated tld. */
const regional = (brand: string, tlds: string): string[] =>
    tlds
        .split(/\s+/)
        .filter(Boolean)
        .map((tld) => `${brand}.${tld}`);

/** Microsoft's consumer domains, regional ones included; one mailbox system. */
const MICROSOFT_DOMAINS = [
    'msn.com',
    'passport.com',
    'windowslive.com',
    ...regional(
        'outlook',
        `com ae at be bg ch cl co co.id co.il co.in co.jp co.kr co.nz co.th co.uk
        com.ar com.au com.br com.co com.mx com.my com.pe com.ph com.sg com.tr
        com.vn cz de dk ee eg es fi fr gr hk hr hu ie in it jp kr lt lv my nl no
        nz ph pk pl pt qa ro rs ru sa se sg si sk tw ua vn`,
    ),
    ...regional(
        'hotmail',
        `com at be ca ch cl co.il co.in co.jp co.kr co.nz co.th co.uk co.za
        com.ar com.au com.br com.hk com.mx com.tr com.tw com.vn cz de dk es fi
        fr gr hu ie it my nl no ph pt se sg sk`,
    ),
    ...regional(
        'live',
        `com at be ca ch cl cn co.kr co.uk co.za com.ar com.au com.mx com.my
        com.ph com.pt com.sg de dk fi fr hk ie in it jp nl no ru se`,
    ),
];

const DOMAIN_TO_PROVIDER: Record<string, string> = {
    'gmail.com': 'gmail',
    'googlemail.com': 'gmail',
    'icloud.com': 'icloud',
    'me.com': 'icloud',
    'mac.com': 'icloud',
    ...Object.fromEntries(MICROSOFT_DOMAINS.map((d) => [d, 'outlook'])),
    'proton.me': 'proton',
    'protonmail.com': 'proton',
    'protonmail.ch': 'proton',
    'pm.me': 'proton',
    'fastmail.com': 'fastmail',
    'fastmail.fm': 'fastmail',
    'zoho.com': 'zoho',
    'zohomail.com': 'zoho',
    'zoho.eu': 'zoho',
    'zohomail.eu': 'zoho',
    'zoho.in': 'zoho',
    'zohomail.in': 'zoho',
    'yandex.com': 'yandex',
    'yandex.ru': 'yandex',
    'yandex.by': 'yandex',
    'yandex.kz': 'yandex',
    'yandex.ua': 'yandex',
    'ya.ru': 'yandex',
    'yahoo.com': 'yahoo',
    'yahoo.co.uk': 'yahoo',
    'yahoo.ca': 'yahoo',
    'yahoo.com.au': 'yahoo',
};

/** Aliases that resolve to the same inbox on the provider side. */
const DOMAIN_NONDISTINCT: Record<string, string> = {
    'googlemail.com': 'gmail.com',
};

/**
 * Canonical form used for the `user.clean_email` column and for duplicate
 * detection. Lowercases, collapses nondistinct domains, strips provider-
 * insignificant characters.
 */
export function cleanEmail(email: string): string {
    const lower = email.toLowerCase();
    const [localRaw, domainRaw] = lower.split('@');
    if (!domainRaw) return lower;

    const parts: Parts = {
        local: localRaw,
        domain: DOMAIN_NONDISTINCT[domainRaw] ?? domainRaw,
    };

    // Nothing is assumed about a domain we don't know: lowercasing only.
    const provider = PROVIDERS[DOMAIN_TO_PROVIDER[parts.domain] ?? ''];
    for (const rule of provider?.rules ?? []) RULES[rule](parts);

    return `${parts.local}@${parts.domain}`;
}

/**
 * Whether a stored address is the one looked up, ignoring case. Re-check SQL
 * email matches with this: the MySQL collations also fold accents (`á` = `a`).
 */
export function isSameAddress(
    stored: string | null | undefined,
    lookedUp: string,
): boolean {
    return (
        typeof stored === 'string' &&
        stored.trim().toLowerCase() === lookedUp.trim().toLowerCase()
    );
}

/**
 * Controls, format characters (soft hyphen, zero-width, bidi marks), separators
 * and other default-ignorables. They render as nothing and mail systems drop
 * them, so `a@x.com\u00AD` is delivered to `a@x.com`.
 */
const INVISIBLE_CHAR = /[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/u;
const INVISIBLE_CHARS = new RegExp(INVISIBLE_CHAR.source, 'gu');

/**
 * Lookup gate for an address that may already be stored, invisible characters
 * included. `isEmail` alone throws on non-strings and passes quoted parts.
 */
export function isWellFormedEmail(email: unknown): email is string {
    return (
        typeof email === 'string' &&
        !/["<>]/u.test(email) &&
        validator.isEmail(email)
    );
}

/**
 * Whether the domain has a character a mailer replaces with a plain one, so
 * `x@gm\u00AAil.com` is delivered to `x@gmail.com`.
 */
function hasCompatibilityDomain(email: string): boolean {
    const domain = email.slice(email.lastIndexOf('@') + 1);
    return domain.normalize('NFKC') !== domain.normalize('NFC');
}

/**
 * Storage gate: well formed, free of invisible characters, and with a domain
 * that isn't another spelling of a plain one.
 */
export function isStorableEmail(email: unknown): boolean {
    return (
        isWellFormedEmail(email) &&
        !INVISIBLE_CHAR.test(email) &&
        !hasCompatibilityDomain(email)
    );
}

/** Strips `+` on any domain. For abuse decisions only, never for identity. */
export function abuseKey(email: string): string {
    const [local, domain] = cleanEmail(email).split('@');
    return domain ? `${local.split('+')[0]}@${domain}` : local;
}

/** Whether we have asserted how this domain treats its own local parts. */
export function isProviderCanonicalized(email: string): boolean {
    const domain = email.toLowerCase().split('@')[1] ?? '';
    return Boolean(DOMAIN_TO_PROVIDER[DOMAIN_NONDISTINCT[domain] ?? domain]);
}

/** The domain as a mailer resolves it: ASCII (UTS 46), no trailing dot. */
function deliveryDomain(domain: string): string {
    return (domainToASCII(domain) || domain.toLowerCase()).replace(/\.+$/, '');
}

/** A blocklist entry in the same form as the address it's compared with. */
function normalizeBlockedEntry(entry: string): string {
    const at = entry.lastIndexOf('@');
    const local = entry.slice(0, at + 1).toLowerCase();
    const host = entry.slice(at + 1);
    const dot = host.startsWith('.') ? '.' : '';
    return `${local}${dot}${deliveryDomain(host.slice(dot.length))}`;
}

/**
 * Returns true when the (cleaned) email's domain equals a blocked entry or is a
 * subdomain of it, case-insensitively. Entries containing `@` or starting with
 * `.` already carry a boundary and match the address suffix as written.
 * Compares the domain a mailer would deliver to, so stored addresses with
 * invisible characters or a trailing dot match too.
 */
export function isBlockedEmail(
    email: string,
    blockedDomains: readonly string[] | undefined,
): boolean {
    if (!blockedDomains || blockedDomains.length === 0) return false;
    const stripped = email.replace(INVISIBLE_CHARS, '');
    const at = stripped.lastIndexOf('@');
    const clean = cleanEmail(
        at === -1
            ? stripped
            : `${stripped.slice(0, at)}@${deliveryDomain(stripped.slice(at + 1))}`,
    );
    const domain = clean.slice(clean.lastIndexOf('@') + 1);
    return blockedDomains.some((entry) => {
        const blocked = normalizeBlockedEntry(entry);
        if (blocked.includes('@') || blocked.startsWith('.')) {
            return clean.endsWith(blocked);
        }
        return domain === blocked || domain.endsWith(`.${blocked}`);
    });
}

/** The addresses of `to` that no `email.notify.validate` listener declined. */
export async function mayEmailNotify(
    events: Pick<EventClient, 'emitAndWait'>,
    kind: EmailNotifyKind,
    to: string[],
): Promise<Set<string>> {
    const event: EmailNotifyValidateEvent = {
        kind,
        recipients: to.map((address) => ({ to: address, allow: true })),
    };
    // A listener that throws leaves `allow` as it was, so the email still goes.
    if (to.length > 0) {
        await events.emitAndWait('email.notify.validate', event, {});
    }
    return new Set(event.recipients.filter((r) => r.allow).map((r) => r.to));
}
