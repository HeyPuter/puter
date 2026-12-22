/**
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

import { describe, expect, it, vi } from 'vitest';
import validator from 'validator';
import {
    cleanEmail,
    isBlockedEmail,
    isSameAddress,
    isStorableEmail,
    isWellFormedEmail,
    mayEmailNotify,
} from './email.ts';
import { EventClient } from '../clients/event/EventClient.ts';
import type { EmailNotifyValidateEvent } from '../clients/event/types.ts';

describe('cleanEmail', () => {
    it('lowercases the whole address', () => {
        expect(cleanEmail('Foo.Bar@Example.COM')).toBe('foo.bar@example.com');
    });

    // `+` is a convention the receiving domain defines, not a rule of SMTP.
    it('keeps subaddressing on a domain whose semantics we do not know', () => {
        expect(cleanEmail('foo+newsletter@example.com')).toBe(
            'foo+newsletter@example.com',
        );
    });

    it('strips subaddressing for a provider that defines it', () => {
        expect(cleanEmail('foo+newsletter@outlook.com')).toBe(
            'foo@outlook.com',
        );
    });

    it('strips subaddressing on regional Microsoft domains', () => {
        expect(cleanEmail('Foo+x1@outlook.jp')).toBe('foo@outlook.jp');
        expect(cleanEmail('foo.bar+x@hotmail.co.uk')).toBe(
            'foo.bar@hotmail.co.uk',
        );
        expect(cleanEmail('foo+x@live.jp')).toBe('foo@live.jp');
    });

    it('strips subaddressing for the other providers that deliver tags', () => {
        expect(cleanEmail('foo+x@protonmail.ch')).toBe('foo@protonmail.ch');
        expect(cleanEmail('foo+x@zohomail.eu')).toBe('foo@zohomail.eu');
        expect(cleanEmail('foo+x@yandex.ru')).toBe('foo@yandex.ru');
    });

    it('drops dots and subaddressing for gmail', () => {
        expect(cleanEmail('foo.bar+tag@gmail.com')).toBe('foobar@gmail.com');
    });

    it('collapses googlemail.com onto gmail.com before applying gmail rules', () => {
        expect(cleanEmail('foo.bar@googlemail.com')).toBe('foobar@gmail.com');
    });

    // Apple allocates the exact string: both of these can have owners.
    it('keeps dots for icloud, which treats them as significant', () => {
        expect(cleanEmail('foo.bar@icloud.com')).toBe('foo.bar@icloud.com');
        expect(cleanEmail('foobar@icloud.com')).toBe('foobar@icloud.com');
        for (const domain of ['icloud.com', 'me.com', 'mac.com']) {
            expect(cleanEmail(`a.b@${domain}`)).not.toBe(
                cleanEmail(`ab@${domain}`),
            );
        }
    });

    it('still drops `+` for icloud, which does fold subaddressing', () => {
        expect(cleanEmail('foo.bar+tag@icloud.com')).toBe(
            'foo.bar@icloud.com',
        );
    });

    it('keeps `+` for yahoo, which treats it as significant', () => {
        expect(cleanEmail('foo+tag@yahoo.com')).toBe('foo+tag@yahoo.com');
        expect(cleanEmail('foo.bar+tag@yahoo.co.uk')).toBe(
            'foo.bar+tag@yahoo.co.uk',
        );
    });

    it('leaves dots alone for providers with no dot rule', () => {
        expect(cleanEmail('foo.bar@example.com')).toBe('foo.bar@example.com');
    });

    it('returns the lowercased input when there is no domain part', () => {
        expect(cleanEmail('NoAtSign')).toBe('noatsign');
    });
});

describe('isSameAddress', () => {
    it('ignores case and surrounding space', () => {
        expect(isSameAddress('Foo@Example.com ', 'foo@example.COM')).toBe(true);
    });

    it('tells accent variants apart', () => {
        expect(isSameAddress('foo@gmáil.com', 'foo@gmail.com')).toBe(false);
        expect(isSameAddress('fóo@gmail.com', 'foo@gmail.com')).toBe(false);
    });

    it('never matches a missing address', () => {
        expect(isSameAddress(null, 'foo@example.com')).toBe(false);
        expect(isSameAddress(undefined, '')).toBe(false);
    });
});

describe('isBlockedEmail', () => {
    it('is false when no block list is configured', () => {
        expect(isBlockedEmail('a@mailinator.com', undefined)).toBe(false);
        expect(isBlockedEmail('a@mailinator.com', [])).toBe(false);
    });

    it('blocks an exact domain match', () => {
        expect(isBlockedEmail('a@mailinator.com', ['mailinator.com'])).toBe(
            true,
        );
    });

    it('blocks subdomains via suffix matching', () => {
        expect(isBlockedEmail('a@sub.mailinator.com', ['mailinator.com'])).toBe(
            true,
        );
    });

    it('allows an unlisted domain', () => {
        expect(isBlockedEmail('a@example.com', ['mailinator.com'])).toBe(false);
    });

    it('does not block a different domain that merely ends in the same characters', () => {
        expect(
            isBlockedEmail('a@notmailinator.com', ['mailinator.com']),
        ).toBe(false);
    });

    it('applies the same label boundary to a bare TLD entry', () => {
        expect(isBlockedEmail('a@site.guru', ['ru'])).toBe(false);
        expect(isBlockedEmail('a@site.ru', ['ru'])).toBe(true);
    });

    it('still matches a full-address entry', () => {
        expect(isBlockedEmail('spammer@x.com', ['spammer@x.com'])).toBe(true);
    });

    it('matches on the cleaned address, so aliasing cannot bypass the list', () => {
        expect(
            isBlockedEmail('A.B+tag@MAILINATOR.com', ['mailinator.com']),
        ).toBe(true);
        expect(
            isBlockedEmail('first.last+tag@googlemail.com', ['@gmail.com']),
        ).toBe(true);
    });

    it('ignores case in the configured suffixes too', () => {
        expect(isBlockedEmail('a@mailinator.com', ['Mailinator.COM'])).toBe(
            true,
        );
        expect(isBlockedEmail('a@Mailinator.com', ['Mailinator.com'])).toBe(
            true,
        );
    });

    it('matches the domain a mailer delivers to', () => {
        // Mailers drop these characters and the trailing dot, so a stored
        // address carrying them still lands on the blocked domain.
        for (const email of [
            'a@mailinator.com\u00AD',
            'a@mail\u200Binator.com',
            'a@mailinator.com\u2060',
            'a@mailinator.com\uFEFF',
            'a@mailinator.com.',
            'a@MAILINATOR.COM.',
            'a@sub.mailinator.com\u00AD',
            'a@\uFF4Dailinator.com',
            'a@mailinator\u3002com',
        ])
            expect(isBlockedEmail(email, ['mailinator.com'])).toBe(true);
        expect(isBlockedEmail('a\u00AD@x.com', ['a@x.com'])).toBe(true);
        expect(isBlockedEmail('a@x.com\u00AD', ['a@x.com'])).toBe(true);
        expect(isBlockedEmail('a@example.com\u00AD', ['mailinator.com'])).toBe(
            false,
        );
    });

    it('matches a Unicode domain however either side spells it', () => {
        for (const entry of ['münchen.de', 'MÜNCHEN.de', 'xn--mnchen-3ya.de']) {
            expect(isBlockedEmail('jürgen@münchen.de', [entry])).toBe(true);
            expect(isBlockedEmail('j@xn--mnchen-3ya.de', [entry])).toBe(true);
            expect(isBlockedEmail('j@sub.münchen.de', [entry])).toBe(true);
        }
        expect(isBlockedEmail('j@sub.münchen.de', ['.münchen.de'])).toBe(true);
        expect(isBlockedEmail('jürgen@münchen.de', ['jürgen@münchen.de'])).toBe(
            true,
        );
        expect(isBlockedEmail('j@munchen.de', ['münchen.de'])).toBe(false);
    });
});

describe('isWellFormedEmail', () => {
    it('accepts an address stored before invisible characters were refused', () => {
        expect(isWellFormedEmail('a@example.com\u00AD')).toBe(true);
        expect(isStorableEmail('a@example.com\u00AD')).toBe(false);
    });

    it('refuses what isStorableEmail refuses for markup and non-strings', () => {
        for (const bad of ['a<b@example.com', '"<x>"@example.com', 1, null])
            expect(isWellFormedEmail(bad)).toBe(false);
    });
});

describe('isStorableEmail', () => {
    const markup = '"<img/src=x/onerror=alert(1)>"@example.com';

    it('refuses a quoted local part that carries markup', () => {
        // The reason this gate exists: the library on its own says yes.
        expect(validator.isEmail(markup)).toBe(true);
        expect(isStorableEmail(markup)).toBe(false);
    });

    it('refuses the bare metacharacters too', () => {
        for (const bad of ['a<b@example.com', 'a>b@example.com', 'a"b@example.com'])
            expect(isStorableEmail(bad)).toBe(false);
    });

    it('answers for a non-string instead of throwing', () => {
        // A throw where a public route reaches this is a 500, not a 400.
        expect(() => validator.isEmail(1 as unknown as string)).toThrow();
        for (const bad of [1, null, undefined, {}, []])
            expect(isStorableEmail(bad)).toBe(false);
    });

    it('refuses a domain a mailer reads as a different spelling', () => {
        for (const bad of [
            'a@gm\u00AAil.com',
            'a@yaho\u00BA.com',
            'a@16\u00B3.com',
            'a@\u1D4Dmail.com',
        ])
            expect(isStorableEmail(bad)).toBe(false);
        for (const good of ['a@m\u00FCnchen.de', 'a@stra\u00DFe.de', '\u00AA@example.com'])
            expect(isStorableEmail(good)).toBe(true);
    });

    it('refuses invisible and format characters a mailer would drop', () => {
        for (const bad of [
            'a@mailinator.com\u00AD',
            'a\u00AD@example.com',
            'a@exa\u200Bmple.com',
            'a@example.com\u200E',
            'a@example.com\u202E',
            'a@example.com\u2060',
            'a@example.com\uFEFF',
            'a@example.com\u034F',
            'a@example.com\u0600',
            'a\u00A0b@example.com',
            'a@example.com\u0000',
        ]) {
            expect(isStorableEmail(bad)).toBe(false);
        }
        // The library on its own says yes to the soft hyphen.
        expect(validator.isEmail('a@mailinator.com\u00AD')).toBe(true);
    });

    it('still accepts addresses people actually have', () => {
        for (const good of [
            "o'brien@example.com",
            'a&b@example.com',
            'foo.bar+tag@gmail.com',
            'user_name-1@sub.example.co.uk',
            'jürgen@münchen.de',
        ])
            expect(isStorableEmail(good)).toBe(true);
    });
});

describe('mayEmailNotify', () => {
    const addresses = ['a@example.com', 'b@example.com', 'c@example.com'];

    it('allows every address when nothing listens', async () => {
        const allowed = await mayEmailNotify(
            new EventClient(),
            'file_shared_invite',
            addresses,
        );
        expect([...allowed]).toEqual(addresses);
    });

    it('asks once for the whole list, each entry starting allowed', async () => {
        const events = new EventClient();
        const seen: EmailNotifyValidateEvent[] = [];
        events.on('email.notify.validate', (_key, data) => {
            seen.push(structuredClone(data));
        });
        await mayEmailNotify(events, 'file_shared_invite', addresses);
        expect(seen).toEqual([
            {
                kind: 'file_shared_invite',
                recipients: addresses.map((to) => ({ to, allow: true })),
            },
        ]);
        // Nobody to ask about, so nothing is emitted.
        await mayEmailNotify(events, 'file_shared_invite', []);
        expect(seen).toHaveLength(1);
    });

    it('declines each entry left with a falsy answer, as `email.validate` does', async () => {
        for (const answer of [false, undefined, null, 0]) {
            const events = new EventClient();
            events.on('email.notify.validate', (_key, data) => {
                (data.recipients[1] as { allow: unknown }).allow = answer;
            });
            const allowed = await mayEmailNotify(
                events,
                'file_shared_invite',
                addresses,
            );
            expect([...allowed]).toEqual(['a@example.com', 'c@example.com']);
        }
    });

    it('allows every address when a listener throws', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const events = new EventClient();
        events.on('email.notify.validate', () => {
            throw new Error('listener failed');
        });
        const allowed = await mayEmailNotify(
            events,
            'app-user-feedback',
            addresses,
        );
        expect([...allowed]).toEqual(addresses);
        error.mockRestore();
    });
});
