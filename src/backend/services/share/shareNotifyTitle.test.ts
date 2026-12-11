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

import { describe, expect, it } from 'vitest';
import {
    digestItemPaths,
    digestLines,
    digestSubject,
    mergeDigestEntry,
    mergeShareSender,
    shareNotifyTitle,
    shareSendersFromFields,
} from './shareNotifyTitle';

describe('shareNotifyTitle', () => {
    it('reads the same for one sender as it did before grouping', () => {
        expect(shareNotifyTitle([{ username: 'alice', count: 1 }])).toBe(
            'alice shared an item with you',
        );
        expect(shareNotifyTitle([{ username: 'alice', count: 3 }])).toBe(
            'alice shared 3 items with you',
        );
    });

    it('names two senders and totals what they shared', () => {
        expect(
            shareNotifyTitle([
                { username: 'alice', count: 3 },
                { username: 'bob', count: 2 },
            ]),
        ).toBe('alice and bob shared 5 items with you');
    });

    it('counts the rest once there are more names than fit', () => {
        const senders = [
            { username: 'alice', count: 1 },
            { username: 'bob', count: 1 },
            { username: 'carol', count: 1 },
        ];
        expect(shareNotifyTitle(senders)).toBe(
            'alice, bob and 1 other shared 3 items with you',
        );
        expect(
            shareNotifyTitle([...senders, { username: 'dave', count: 6 }]),
        ).toBe('alice, bob and 2 others shared 9 items with you');
    });

    it('says something sensible when a sender has no username', () => {
        expect(shareNotifyTitle([{ username: '', count: 1 }])).toBe(
            'Someone shared an item with you',
        );
        expect(shareNotifyTitle([])).toBe('Someone shared 0 items with you');
    });
});

describe('mergeShareSender', () => {
    it('adds to a sender already in the list', () => {
        expect(
            mergeShareSender([{ username: 'alice', count: 2 }], 'alice', 3),
        ).toEqual([{ username: 'alice', count: 5 }]);
    });

    it('appends a new sender in the order they arrived', () => {
        expect(
            mergeShareSender([{ username: 'alice', count: 1 }], 'bob', 2),
        ).toEqual([
            { username: 'alice', count: 1 },
            { username: 'bob', count: 2 },
        ]);
    });

    it('leaves the list it was given alone', () => {
        const senders = [{ username: 'alice', count: 1 }];
        mergeShareSender(senders, 'alice', 4);
        expect(senders).toEqual([{ username: 'alice', count: 1 }]);
    });

    it('groups every nameless sender together', () => {
        expect(mergeShareSender([], undefined, 1)).toEqual([
            { username: 'Someone', count: 1 },
        ]);
    });
});

describe('shareSendersFromFields', () => {
    it('reads back the grouped shape', () => {
        expect(
            shareSendersFromFields({
                senders: [{ username: 'alice', count: 2 }],
            }),
        ).toEqual([{ username: 'alice', count: 2 }]);
    });

    it('reads the single-sender shape written before grouping existed', () => {
        // A notification can outlive the deploy that changes its shape;
        // dropping its sender would make the next share read as the first.
        expect(
            shareSendersFromFields({ username: 'alice', count: 3 }),
        ).toEqual([{ username: 'alice', count: 3 }]);
    });

    it('has nothing to say about fields that carry no sender', () => {
        expect(shareSendersFromFields(undefined)).toEqual([]);
        expect(shareSendersFromFields({})).toEqual([]);
        expect(shareSendersFromFields({ count: 0 })).toEqual([]);
    });

    it('drops a malformed sender rather than counting it as zero items', () => {
        expect(
            shareSendersFromFields({
                senders: [
                    { username: 'alice', count: 2 },
                    { username: 'bob', count: 'nonsense' },
                ],
            }),
        ).toEqual([{ username: 'alice', count: 2 }]);
    });
});

describe('email digests', () => {
    const item = (name: string, link?: string) =>
        link === undefined ? { name } : { name, link };

    it('names the item for a single share, counts for more', () => {
        expect(
            digestSubject([
                { username: 'alice', count: 1, items: [item('a.txt')] },
            ]),
        ).toBe('alice shared a.txt with you');
        expect(
            digestSubject(
                [
                    { username: 'alice', count: 1, items: [item('a.txt')] },
                    { username: 'bob', count: 2, items: [item('b.txt')] },
                ],
                { suffix: 'on Puter' },
            ),
        ).toBe('alice and bob shared 3 items with you on Puter');
    });

    it('keeps a name to one line in the subject', () => {
        // A name is free-form and the subject is a header.
        const subject = digestSubject([
            {
                username: 'alice',
                count: 1,
                items: [item('report\r\nBcc: someone@elsewhere.test.txt')],
            },
        ]);
        expect(subject).not.toMatch(/[\r\n]/u);
        expect(subject).toBe(
            'alice shared report Bcc: someone@elsewhere.test.txt with you',
        );
    });

    it('does not let one name run away with the subject', () => {
        const subject = digestSubject([
            { username: 'alice', count: 1, items: [item('x'.repeat(400))] },
        ]);
        expect(subject.length).toBeLessThan(200);
    });

    it('renders one line per sender, naming what it can', () => {
        expect(
            digestLines([
                { username: 'alice', count: 1, items: [item('a.txt')] },
                {
                    username: 'bob',
                    count: 5,
                    items: [item('b.txt'), item('c.txt')],
                },
                { username: 'carol', count: 2, items: [] },
            ]),
        ).toEqual([
            {
                sender: 'alice',
                what: 'a.txt',
                lead: '',
                items: [item('a.txt')],
                trail: '',
            },
            {
                sender: 'bob',
                what: '5 items — b.txt, c.txt, +3 more',
                lead: '5 items — ',
                items: [item('b.txt'), item('c.txt')],
                trail: ', +3 more',
            },
            {
                sender: 'carol',
                what: '2 items',
                lead: '2 items',
                items: [],
                trail: '',
            },
        ]);
    });

    it('words a single unnamed item in the singular', () => {
        expect(
            digestLines([{ username: 'alice', count: 1, items: [] }]),
        ).toEqual([
            {
                sender: 'alice',
                what: 'an item',
                lead: 'an item',
                items: [],
                trail: '',
            },
        ]);
    });

    // The linked form has to read as the sentence form: whatever the template
    // renders between `lead` and `trail`, the two must not describe different
    // shares.
    it('composes the same wording from the link parts as from `what`', () => {
        for (const line of digestLines([
            { username: 'alice', count: 1, items: [item('a.txt', 'l1')] },
            {
                username: 'bob',
                count: 5,
                items: [item('b.txt', 'l2'), item('c.txt')],
            },
            { username: 'carol', count: 2, items: [] },
        ])) {
            const rebuilt =
                line.lead +
                line.items.map((each) => each.name).join(', ') +
                line.trail;
            expect(rebuilt).toBe(line.what);
        }
    });

    it('lists every addressable item once, across senders, for one link', () => {
        const paths = digestItemPaths([
            {
                username: 'alice',
                count: 3,
                items: [
                    { name: 'a.txt', link: 'l1', path: '/alice/u1/a.txt' },
                    { name: 'plain.txt' },
                    { name: 'a.txt', link: 'l1', path: '/alice/u1/a.txt' },
                ],
            },
            {
                username: 'bob',
                count: 1,
                items: [{ name: 'b.txt', link: 'l2', path: '/bob/u2/b.txt' }],
            },
        ]);
        expect(paths).toEqual(['/alice/u1/a.txt', '/bob/u2/b.txt']);
    });

    it('merges a sender back into their own digest entry', () => {
        const merged = mergeDigestEntry(
            [{ username: 'alice', count: 1, items: [item('a.txt', 'l1')] }],
            'alice',
            2,
            [item('b.txt', 'l2')],
        );
        expect(merged).toEqual([
            {
                username: 'alice',
                count: 3,
                items: [item('a.txt', 'l1'), item('b.txt', 'l2')],
            },
        ]);
    });

    it('carries the issuing app onto the line, as "via"', () => {
        const merged = mergeDigestEntry([], 'alice', 1, [item('a.txt')], 'Draw');
        expect(merged).toEqual([
            { username: 'alice', count: 1, items: [item('a.txt')], app: 'Draw' },
        ]);
        expect(digestLines(merged)).toMatchObject([
            { sender: 'alice', what: 'a.txt', via: 'Draw' },
        ]);
        // No app, no `via` key — the template's {{#if}} must see nothing.
        expect(digestLines([{ username: 'bob', count: 1, items: [] }])[0])
            .not.toHaveProperty('via');
    });

    it('drops the app when one sender arrives through two sources', () => {
        const viaApp = mergeDigestEntry([], 'alice', 1, [item('a.txt')], 'Draw');
        // Same app again: attribution holds.
        expect(
            mergeDigestEntry(viaApp, 'alice', 1, [item('b.txt')], 'Draw')[0].app,
        ).toBe('Draw');
        // A plain share, or another app, makes the line nobody's to claim.
        expect(mergeDigestEntry(viaApp, 'alice', 1, [])[0].app).toBeNull();
        expect(
            mergeDigestEntry(viaApp, 'alice', 1, [], 'Notes')[0].app,
        ).toBeNull();
        // A different sender keeps their own attribution.
        const two = mergeDigestEntry(viaApp, 'bob', 1, [], 'Notes');
        expect(two.map((entry) => entry.app)).toEqual(['Draw', 'Notes']);
    });
});
