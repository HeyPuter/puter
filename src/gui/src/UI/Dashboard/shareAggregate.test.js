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
import { aggregateOwners, aggregateShares, linkShareState, missingPathsFor } from './shareAggregate.js';

// The helper labels some rows through i18n. Row names are plain text that the
// dialog encodes, so an HTML-encoded label would show its entities.
globalThis.i18n = (key, _args, encode = true) => (encode ? `encoded:${key}` : key);

const grant = (holder, mode, extra = {}) => ({ holder, mode, ...extra });

describe('aggregateShares', () => {
    it('gives a person one row across the items they hold', () => {
        const groups = aggregateShares(['/me/a', '/me/b'], new Map([
            ['/me/a', [grant('ann', 'read')]],
            ['/me/b', [grant('ann', 'read')]],
        ]));

        expect(groups).toHaveLength(1);
        expect(groups[0]).toMatchObject({
            key: 'user:ann',
            name: 'ann',
            directPaths: ['/me/a', '/me/b'],
            mode: 'read',
            accessCount: 2,
        });
    });

    it('reports a mode of null when the grants disagree', () => {
        const groups = aggregateShares(['/me/a', '/me/b'], new Map([
            ['/me/a', [grant('ann', 'read')]],
            ['/me/b', [grant('ann', 'write')]],
        ]));

        // The dialog opens on a placeholder rather than presenting one item's
        // mode as the whole selection's.
        expect(groups[0].mode).toBe(null);
    });

    it('counts a person who holds only some of the items', () => {
        const groups = aggregateShares(['/me/a', '/me/b', '/me/c'], new Map([
            ['/me/a', [grant('ann', 'read')]],
            ['/me/b', []],
            ['/me/c', [grant('ann', 'read')]],
        ]));

        expect(groups[0].accessCount).toBe(2);
        expect(groups[0].directPaths).toEqual(['/me/a', '/me/c']);
    });

    it('keeps inherited grants out of what the dialog can change', () => {
        const groups = aggregateShares(['/me/a', '/me/b'], new Map([
            ['/me/a', [grant('ann', 'read')]],
            ['/me/b', [grant('ann', 'read', { inheritedFrom: '/me/Documents' })]],
        ]));

        expect(groups[0].directPaths).toEqual(['/me/a']);
        expect(groups[0].inheritedPaths).toEqual(['/me/b']);
        expect(groups[0].inheritedFrom).toBe('/me/Documents');
        // Reachable either way, so both items count as shared with them.
        expect(groups[0].accessCount).toBe(2);
    });

    it('drops the single-ancestor label when inherited grants come from several', () => {
        const groups = aggregateShares(['/me/a', '/me/b'], new Map([
            ['/me/a', [grant('ann', 'read', { inheritedFrom: '/me/Documents' })]],
            ['/me/b', [grant('ann', 'read', { inheritedFrom: '/me/Pictures' })]],
        ]));

        expect(groups[0].inheritedFrom).toBe(null);
        expect(groups[0].inheritedMode).toBe('read');
    });

    it('counts the folders inherited grants come through, not the items', () => {
        const groups = aggregateShares(['/me/D/a', '/me/D/b', '/me/D/c', '/me/P/d'], new Map([
            ['/me/D/a', [grant('ann', 'read', { inheritedFrom: '/me/D' })]],
            ['/me/D/b', [grant('ann', 'read', { inheritedFrom: '/me/D' })]],
            ['/me/D/c', [grant('ann', 'read', { inheritedFrom: '/me/D' })]],
            ['/me/P/d', [grant('ann', 'read', { inheritedFrom: '/me/P' })]],
        ]));

        expect(groups[0].inheritedFolderCount).toBe(2);
    });

    it('keys an invitation by its email, apart from any username', () => {
        const groups = aggregateShares(['/me/a', '/me/b'], new Map([
            ['/me/a', [grant(null, 'read', { pending: true, recipientEmail: 'ann@example.com' })]],
            ['/me/b', [grant('ann', 'write')]],
        ]));

        expect(groups.map((g) => g.key)).toEqual(['invite:ann@example.com', 'user:ann']);
        expect(groups[0]).toMatchObject({
            pending: true,
            pendingPaths: ['/me/a'],
            pendingMode: 'read',
            directPaths: [],
        });
        expect(groups[1].directPaths).toEqual(['/me/b']);
    });

    it('keeps an invitation whose address was withheld, unnamed and unactionable', () => {
        // Hiding the row would under-report who reaches the item.
        const groups = aggregateShares(['/me/a', '/me/b'], new Map([
            ['/me/a', [grant(null, 'read', { pending: true, uid: 's1' })]],
            ['/me/b', [grant(null, 'read', { pending: true, uid: 's2' })]],
        ]));

        // Two invites, not one row folded together on the empty name.
        expect(groups).toHaveLength(2);
        expect(groups.map((g) => g.key)).toEqual(['invite:s1', 'invite:s2']);
        for ( const group of groups ) {
            expect(group).toMatchObject({
                anonymous: true,
                pending: true,
                name: 'share_invited_someone',
                accessCount: 1,
            });
        }
    });

    it('counts an item once when two grants on it name the same person', () => {
        // Two holders can grant the same access; the item is still one item.
        const groups = aggregateShares(['/me/a'], new Map([
            ['/me/a', [
                grant('ann', 'read', { issuer: 'me' }),
                grant('ann', 'read', { issuer: 'bob' }),
            ]],
        ]));

        expect(groups[0].directPaths).toEqual(['/me/a']);
        expect(groups[0].accessCount).toBe(1);
    });

    it('shows the stronger grant when two issuers grant the same person', () => {
        const groups = aggregateShares(['/me/a', '/me/b'], new Map([
            ['/me/a', [
                grant('ann', 'read', { issuer: 'me' }),
                grant('ann', 'write', { issuer: 'bob' }),
            ]],
            ['/me/b', [
                grant('ann', 'write', { issuer: 'bob' }),
                grant('ann', 'read', { issuer: 'me' }),
            ]],
        ]));

        expect(groups[0].mode).toBe('write');
    });

    it('lists who issued the grants and invitations, but not inherited ones', () => {
        const groups = aggregateShares(['/me/a', '/me/b'], new Map([
            ['/me/a', [
                grant('ann', 'read', { issuer: 'me' }),
                grant('ann', 'write', { issuer: 'bob' }),
            ]],
            ['/me/b', [grant('ann', 'read', { issuer: 'carl', inheritedFrom: '/me' })]],
        ]));

        expect(groups[0].issuers).toEqual(['me', 'bob']);
    });

    it('lists people in the order the items first mention them', () => {
        const groups = aggregateShares(['/me/a', '/me/b'], new Map([
            ['/me/a', [grant('zed', 'read')]],
            ['/me/b', [grant('ann', 'read'), grant('zed', 'read')]],
        ]));

        expect(groups.map((g) => g.name)).toEqual(['zed', 'ann']);
    });

    it('ignores items with no listing behind them', () => {
        // A getShares that failed contributes nothing rather than throwing.
        const groups = aggregateShares(['/me/a', '/me/b'], new Map([
            ['/me/a', [grant('ann', 'read')]],
        ]));

        expect(groups[0].accessCount).toBe(1);
    });

    it('skips a grant that names nobody', () => {
        const groups = aggregateShares(['/me/a'], new Map([
            ['/me/a', [grant(null, 'read'), grant('ann', 'read')]],
        ]));

        expect(groups.map((g) => g.name)).toEqual(['ann']);
    });

    it('gives a team a row of its own, named and keyed on the team', () => {
        // A team share names no holder; without this it would be dropped as a
        // grant that names nobody and the share would vanish from the list.
        const groups = aggregateShares(['/me/a'], new Map([
            ['/me/a', [grant(null, 'read', {
                holderTeam: { uid: 't-1', name: 'Acme', handle: 'acme' },
            })]],
        ]));

        expect(groups).toHaveLength(1);
        expect(groups[0]).toMatchObject({
            key: 'team:t-1',
            name: 'Acme',
            teamUid: 't-1',
            mode: 'read',
        });
    });

    it('falls back to the handle, then the uid, for an unnamed team', () => {
        // Whatever team_label says, so a team reads the same here as it does
        // in the recipient suggestions.
        const named = (team) => aggregateShares(['/me/a'], new Map([
            ['/me/a', [grant(null, 'read', { holderTeam: team })]],
        ]))[0].name;

        expect(named({ uid: 't-1', name: null, handle: 'acme' })).toBe('acme');
        expect(named({ uid: 't-1', name: null, handle: null })).toBe('t-1');
    });

    it('keeps a team and a person of the same name apart', () => {
        const groups = aggregateShares(['/me/a'], new Map([
            ['/me/a', [
                grant('ann', 'read'),
                grant(null, 'write', { holderTeam: { uid: 't-1', name: 'ann' } }),
            ]],
        ]));

        expect(groups.map((g) => g.key)).toEqual(['user:ann', 'team:t-1']);
    });

    it('leaves teamUid null on a person, so their row still shares by name', () => {
        const groups = aggregateShares(['/me/a'], new Map([
            ['/me/a', [grant('ann', 'read')]],
        ]));

        expect(groups[0].teamUid).toBe(null);
    });
});

describe('missingPathsFor', () => {
    it('returns the items the person cannot reach at all', () => {
        const paths = ['/me/a', '/me/b', '/me/c'];
        const [group] = aggregateShares(paths, new Map([
            ['/me/a', [grant('ann', 'read')]],
            ['/me/b', [grant('ann', 'read', { inheritedFrom: '/me/Documents' })]],
        ]));

        // Inherited access still counts as reaching the item.
        expect(missingPathsFor(paths, group)).toEqual(['/me/c']);
    });

    it('returns nothing when the person already has every item', () => {
        const paths = ['/me/a'];
        const [group] = aggregateShares(paths, new Map([
            ['/me/a', [grant('ann', 'read')]],
        ]));

        expect(missingPathsFor(paths, group)).toEqual([]);
    });
});

describe('aggregateOwners', () => {
    it('counts each owner once, in first-seen order', () => {
        expect(aggregateOwners(['ann', 'bob', 'ann'])).toEqual([
            { name: 'ann', count: 2 },
            { name: 'bob', count: 1 },
        ]);
    });

    it('skips items whose path names no owner', () => {
        expect(aggregateOwners([null, 'ann', undefined])).toEqual([
            { name: 'ann', count: 1 },
        ]);
    });
});

describe('link shares in the access list', () => {
    it('keeps the item\'s own link share out of the rows', () => {
        const groups = aggregateShares(['/me/a'], new Map([
            ['/me/a', [{ anyone: true, mode: 'read' }, grant('ann', 'read')]],
        ]));
        expect(groups.map((g) => g.key)).toEqual(['user:ann']);
    });

    it('shows one inherited from a folder above, which only that folder can change', () => {
        const groups = aggregateShares(['/me/d/a'], new Map([
            ['/me/d/a', [{ anyone: true, mode: 'write', inheritedFrom: '/me/d' }]],
        ]));
        expect(groups).toHaveLength(1);
        expect(groups[0]).toMatchObject({
            key: 'anyone',
            name: 'share_row_anyone',
            directPaths: [],
            inheritedPaths: ['/me/d/a'],
            inheritedMode: 'write',
            inheritedFrom: '/me/d',
        });
    });
});

describe('linkShareState', () => {
    it('tells links that need no account apart', () => {
        const open = (url, expiresAt = null) => ({ anyone: true, mode: 'read', requireAccount: false, url, expiresAt });
        expect(linkShareState(['/me/a', '/me/b'], new Map([['/me/a', [open('u1')]], ['/me/b', [open('u2')]]])))
            .toEqual({ access: 'public', mode: 'read', urls: ['u1', 'u2'], expiresAt: null, expiryMixed: false });
        expect(linkShareState(['/me/a', '/me/b'], new Map([['/me/a', [open('u1', '2027-01-01')]], ['/me/b', [open('u2')]]])).expiryMixed).toBe(true);
        expect(linkShareState(['/me/a', '/me/b'], new Map([['/me/a', [open('u1')]], ['/me/b', [{ anyone: true, mode: 'read', requireAccount: true }]]])))
            .toEqual({ access: 'mixed', mode: null, mixedKinds: true });
        expect(linkShareState(['/me/a', '/me/b'], new Map([['/me/a', [open('u1')]]])))
            .toEqual({ access: 'mixed', mode: null, mixedKinds: false });
        // One on the folder above is changed there.
        expect(linkShareState(['/me/d/a'], new Map([['/me/d/a', [{ ...open('u1'), inheritedFrom: '/me/d' }]]])).access).toBe('restricted');
    });

    it('is restricted when no item is open to the link', () => {
        expect(linkShareState(['/me/a'], new Map([['/me/a', [grant('ann', 'read')]]])))
            .toEqual({ access: 'restricted', mode: null });
        expect(linkShareState([], new Map())).toEqual({ access: 'restricted', mode: null });
    });

    it('reports the one mode when every item is open at it', () => {
        expect(linkShareState(['/me/a', '/me/b'], new Map([
            ['/me/a', [{ anyone: true, mode: 'read' }]],
            ['/me/b', [{ anyone: true, mode: 'read' }]],
        ]))).toEqual({ access: 'anyone', mode: 'read' });
    });

    it('reports no mode when the open items disagree', () => {
        expect(linkShareState(['/me/a', '/me/b'], new Map([
            ['/me/a', [{ anyone: true, mode: 'read' }]],
            ['/me/b', [{ anyone: true, mode: 'write' }]],
        ]))).toEqual({ access: 'anyone', mode: null });
    });

    it('is mixed when only some items are open, ignoring inherited links', () => {
        expect(linkShareState(['/me/a', '/me/b'], new Map([
            ['/me/a', [{ anyone: true, mode: 'read' }]],
            ['/me/b', [{ anyone: true, mode: 'read', inheritedFrom: '/me' }]],
        ]))).toEqual({ access: 'mixed', mode: null });
    });
});
