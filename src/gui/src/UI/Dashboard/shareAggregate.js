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

import { team_label } from '../../helpers/shareTeams.js';

// Folds the per-item share listings behind the share dialog into one row per
// person, so a selection of many items reads as a single access list. Pure, so
// the rules that decide what a row may change are testable without a DOM.

/**
 * One person's standing across every item the dialog covers.
 *
 * A person's grants split three ways, and only the first is changeable here:
 * `direct` are grants on the items themselves, `inherited` come through an
 * ancestor folder and belong to that folder, `pending` are invitations to an
 * email with no account behind it yet. A key is either a username or an
 * invited email, never both, so `directPaths` and `pendingPaths` never both
 * have entries.
 *
 * @typedef {Object} ShareGroup
 * @property {string} key - Row identity: `user:<username>`, `invite:<email>` or `team:<uid>`
 * @property {string} name - Username, invited email address, or team name
 * @property {string|null} teamUid - Set when the holder is a team, not a person
 * @property {boolean} pending - Invitation with no account behind it yet
 * @property {string[]} directPaths - Items whose grant this dialog can change
 * @property {string[]} pendingPaths - Items the invitation covers
 * @property {string[]} inheritedPaths - Items reached through an ancestor
 * @property {string|null} mode - Mode of the direct grants, null when they disagree
 * @property {string|null} pendingMode - Mode of the invitations, null when they disagree
 * @property {string|null} inheritedMode - Mode of the inherited grants, null when they disagree
 * @property {string|null} inheritedFrom - The one ancestor every inherited grant
 *   comes through, null when there is more than one
 * @property {number} inheritedFolderCount - How many ancestors the inherited
 *   grants come through
 * @property {string[]} issuers - Who issued the direct grants and invitations.
 *   Only the item's owner or a grant's issuer can change or withdraw it.
 * @property {number} accessCount - Items the person can reach, by any of the three
 */

/**
 * The one value every entry shares, or null when they disagree (or there are none).
 *
 * @param {Array<string|null|undefined>} values
 * @returns {string|null}
 */
const uniform = (values) => {
    if ( values.length === 0 ) return null;
    const first = values[0] ?? null;
    return values.every((value) => (value ?? null) === first) ? first : null;
};

// Weakest to strongest.
const MODE_ORDER = ['see', 'list', 'read', 'write', 'manage'];

/** The stronger of two modes. */
const stronger = (a, b) => (MODE_ORDER.indexOf(b) > MODE_ORDER.indexOf(a) ? b : a);

/**
 * Which of the three buckets a share row belongs to. Pending wins over
 * inherited: an invitation carries no username to hang an inherited row on.
 *
 * @param {Object} share
 * @returns {'pending'|'inherited'|'direct'}
 */
const bucket_of = (share) => {
    if ( share.pending ) return 'pending';
    if ( share.inheritedFrom ) return 'inherited';
    return 'direct';
};

/**
 * Row identity and label. A team share names no holder, so it is keyed on the
 * team's uid — a renamed team stays the same row.
 *
 * @param {Object} share
 * @param {'pending'|'inherited'|'direct'} bucket
 * @returns {{ key: string, name: string, teamUid: string|null }|null}
 */
const identify = (share, bucket) => {
    // A link share on the item itself is the "general access" control's
    // business, not a row; one inherited from a folder above is shown, since
    // it can only be changed there.
    if ( share.anyone ) {
        if ( bucket !== 'inherited' || share.mode === 'upload' ) return null;
        if ( share.requireAccount === false ) {
            return { key: 'anyone:no-account', name: i18n('library_link_public', [], false), teamUid: null };
        }
        return { key: 'anyone', name: i18n('share_row_anyone', [], false), teamUid: null };
    }
    const team = share.holderTeam;
    if ( team?.uid ) {
        return { key: `team:${team.uid}`, name: team_label(team), teamUid: team.uid };
    }
    const name = bucket === 'pending'
        ? (share.recipientEmail ?? '')
        : (share.holder ?? '');
    // Withheld address: still reaches someone, and has no name to group on.
    if ( name === '' && bucket === 'pending' ) {
        return {
            key: `invite:${share.uid}`,
            name: i18n('share_invited_someone', [], false),
            teamUid: null,
            anonymous: true,
        };
    }
    if ( name === '' ) return null;
    return {
        key: `${bucket === 'pending' ? 'invite' : 'user'}:${name}`,
        name,
        teamUid: null,
    };
};

/**
 * Collapses per-item share listings into one {@link ShareGroup} per person.
 *
 * Groups come back in the order the listings first mention each person, which
 * keeps the list stable across refreshes. Items with no listing (a request
 * that failed, say) simply contribute nothing.
 *
 * @param {string[]} paths - The items the dialog covers, in display order
 * @param {Map<string, Object[]>} sharesByPath - Each item's `getShares` result
 * @returns {ShareGroup[]}
 */
export const aggregateShares = (paths, sharesByPath) => {
    /** @type {Map<string, Object>} */
    const groups = new Map();

    for ( const item_path of paths ) {
        // The same person can hold more than one grant on an item (different
        // issuers), which must not count as reaching it twice. They hold the
        // stronger of the two.
        const counted = new Set();

        for ( const share of sharesByPath.get(item_path) ?? [] ) {
            const bucket = bucket_of(share);
            const identity = identify(share, bucket);
            if ( ! identity ) continue;
            const { key, name, teamUid, anonymous } = identity;

            if ( counted.has(`${key}|${bucket}`) ) {
                if ( bucket !== 'inherited' ) groups.get(key)._issuers.add(share.issuer);
                const modes = groups.get(key)[`_${bucket}Modes`];
                modes[modes.length - 1] = stronger(modes[modes.length - 1], share.mode);
                continue;
            }
            counted.add(`${key}|${bucket}`);

            if ( ! groups.has(key) ) {
                groups.set(key, {
                    key,
                    name,
                    teamUid,
                    anonymous: anonymous === true,
                    pending: bucket === 'pending',
                    directPaths: [],
                    pendingPaths: [],
                    inheritedPaths: [],
                    _directModes: [],
                    _pendingModes: [],
                    _inheritedModes: [],
                    _inheritedFroms: [],
                    _issuers: new Set(),
                });
            }
            const group = groups.get(key);
            if ( bucket !== 'inherited' ) group._issuers.add(share.issuer);

            if ( bucket === 'pending' ) {
                group.pendingPaths.push(item_path);
                group._pendingModes.push(share.mode);
            } else if ( bucket === 'inherited' ) {
                group.inheritedPaths.push(item_path);
                group._inheritedModes.push(share.mode);
                group._inheritedFroms.push(share.inheritedFrom);
            } else {
                group.directPaths.push(item_path);
                group._directModes.push(share.mode);
            }
        }
    }

    return [...groups.values()].map((group) => {
        const reached = new Set([
            ...group.directPaths,
            ...group.pendingPaths,
            ...group.inheritedPaths,
        ]);
        return {
            key: group.key,
            name: group.name,
            teamUid: group.teamUid,
            anonymous: group.anonymous,
            pending: group.pending,
            directPaths: group.directPaths,
            pendingPaths: group.pendingPaths,
            inheritedPaths: group.inheritedPaths,
            mode: uniform(group._directModes),
            pendingMode: uniform(group._pendingModes),
            inheritedMode: uniform(group._inheritedModes),
            inheritedFrom: uniform(group._inheritedFroms),
            inheritedFolderCount: new Set(group._inheritedFroms).size,
            issuers: [...group._issuers],
            accessCount: reached.size,
        };
    });
};

/**
 * The items a person cannot reach at all — what "add to all" would grant.
 *
 * @param {string[]} paths - The items the dialog covers
 * @param {ShareGroup} group
 * @returns {string[]}
 */
export const missingPathsFor = (paths, group) => {
    const reached = new Set([
        ...group.directPaths,
        ...group.pendingPaths,
        ...group.inheritedPaths,
    ]);
    return paths.filter((item_path) => ! reached.has(item_path));
};

/**
 * Distinct owners of a selection, in first-seen order, with how many items each
 * one owns. A multi-item selection made in the Shared view can span owners.
 *
 * @param {Array<string|null>} owners - One owner per item, in display order
 * @returns {Array<{ name: string, count: number }>}
 */
export const aggregateOwners = (owners) => {
    /** @type {Map<string, {name: string, count: number}>} */
    const seen = new Map();
    for ( const owner of owners ) {
        if ( ! owner ) continue;
        const entry = seen.get(owner) ?? { name: owner, count: 0 };
        entry.count++;
        seen.set(owner, entry);
    }
    return [...seen.values()];
};

/**
 * The `public` state for shares that are all links needing no account.
 *
 * @param {Object[]} shares - From a listing, or from the call that made them
 */
export const publicLinkState = (shares) => {
    const expiries = shares.map((share) => share.expiresAt ?? null);
    return {
        access: 'public',
        mode: 'read',
        urls: shares.map((share) => share.url).filter(Boolean),
        expiresAt: expiries[0] ?? null,
        expiryMixed: expiries.some((expiry) => expiry !== expiries[0]),
    };
};

/**
 * Where the selection stands on "anyone with the link": `restricted` when no
 * item is open, `anyone` (with the one mode, or null when they disagree) when
 * every item is, `mixed` in between. Only a link share on the item itself
 * counts — one inherited from a folder above is that folder's, and one that
 * adds files opens nothing.
 *
 * `public` is every item having a link that needs no account, with those
 * links' addresses and expiry. Items open by different kinds are `mixed`.
 *
 * @param {string[]} paths - The items the dialog covers
 * @param {Map<string, Object[]>} sharesByPath - Each item's `getShares` result
 * @returns {{ access: 'restricted'|'anyone'|'public'|'mixed', mode: string|null, mixedKinds?: boolean, urls?: string[], expiresAt?: string|number|null, expiryMixed?: boolean }}
 */
export const linkShareState = (paths, sharesByPath) => {
    const links = paths.map((item_path) =>
        (sharesByPath.get(item_path) ?? []).find(
            (share) => share?.anyone && share.mode !== 'upload' && ! share.inheritedFrom,
        ),
    );
    const no_account = links.filter((share) => share?.requireAccount === false);
    if ( no_account.length > 0 ) {
        return no_account.length === links.length
            ? publicLinkState(links)
            : { access: 'mixed', mode: null, mixedKinds: links.every(Boolean) };
    }
    const modes = links.map((share) => share?.mode ?? null);
    if ( modes.length === 0 || modes.every((mode) => mode === null) ) {
        return { access: 'restricted', mode: null };
    }
    if ( modes.every((mode) => mode !== null) ) {
        return { access: 'anyone', mode: uniform(modes) };
    }
    return { access: 'mixed', mode: null };
};
