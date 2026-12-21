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

import type { TeamFeature } from './teamFeatures';

/**
 * What core asks of Teams. Nothing here is an implementation: the pair is
 * registered by whatever provides the feature, and a deployment that does not
 * run it registers neither, so every caller treats both as absent.
 */

/** A team, as much of one as core reads back. */
export interface TeamRow {
    id: number;
    uid: string;
    owner_user_id: number;
    kind: string;
    name: string | null;
    handle: string | null;
    deleted_at: string | null;
    created_at: string;
    /** Whether an app acting for a member may read the member list. */
    directory_enabled: number;
    /** Whether its seats, its admins and its owner must hold 2FA. */
    require_2fa: number;
    /** The most accounts it may hold; null for what its owner's plan gives. */
    seat_cap: number | null;
    /** Whether apps it allows may manage its people. */
    apps_manage_enabled: number;
}

/** `null` is an ordinary member. The owner is `TeamRow.owner_user_id`. */
export type TeamRole = 'admin' | null;

/** The seat a user holds, for the gates that ask whether they hold one. */
export interface OrgSeatRow {
    id: number;
    user_id: number;
    uuid: string;
    username: string;
    team_uid: string;
    team_name: string | null;
    owner_user_id: number;
    require_2fa: number;
    role: TeamRole;
}

/** What an account is to the teams it is in, read once for every gate. */
export interface TeamStanding {
    /** The seat it is, if a team created it. */
    seat: OrgSeatRow | null;
    /** Whether a team holds it to 2FA, which an owner or admin can be too. */
    requires2fa: boolean;
    /** Uids of the live teams it owns, oldest first; absent for none. */
    owns?: string[];
}

/** Whom a team's policy is resolved for: one of its seats, or its owner. */
export type PolicySubject = Pick<OrgSeatRow, 'team_uid' | 'user_id'> & {
    role: TeamRole | 'owner';
};

/** Most members one notification fans out to. */
export const NOTIFY_FANOUT_CAP = 500;

/** Who an account may share with: anyone, its own team, or nobody. */
export type TeamSharing = 'on' | 'team' | 'off';

/** `uids` are the only apps allowed, or the ones blocked; unused with `all`. */
export interface TeamAppAccess {
    mode: 'all' | 'allow' | 'block';
    uids: string[];
}

/** What an account of a team may do, with nothing left unset. */
export type TeamPolicy = Record<TeamFeature, boolean> & {
    sharing: TeamSharing;
    /** Sharing with anyone who has the link. */
    publicLinks: boolean;
    apps: TeamAppAccess;
};

/** What limits a team's accounts; not registered where nothing does. */
export interface TeamPolicyStoreContract {
    /** While false, no stored policy applies and none is read. */
    readonly enabled: boolean;
    /** The policy a seat or owner is held to. Throws when it can't be read. */
    effectiveFor(subject: PolicySubject): Promise<TeamPolicy>;
}

/** The reads core makes of teams it did not create. */
export interface TeamStoreContract {
    /** Cached: it runs per request. */
    standingOf(userId: number): Promise<TeamStanding>;
    /** The `seat` of {@link standingOf}. */
    getOrgSeat(userId: number): Promise<OrgSeatRow | null>;
    isMember(teamUid: string, userId: number): Promise<boolean>;
    getByUid(uid: string): Promise<TeamRow | null>;
    getByHandle(handle: string): Promise<TeamRow | null>;
    getByIdIncludingDeleted(id: number): Promise<TeamRow | null>;
    getByIdsIncludingDeleted(ids: number[]): Promise<Map<number, TeamRow>>;
    listGroupIdsForUser(userId: number): Promise<number[]>;
    listMemberIdsByGroupId(groupId: number): Promise<number[]>;
    memberIdsAmong(teamUid: string, userIds: number[]): Promise<number[]>;
    countOwned(ownerUserId: number): Promise<number>;
    countOwnedTeamsWithAccounts(ownerUserId: number): Promise<number>;
}

/** The calls core makes when an account it owns changes. */
export interface TeamServiceContract {
    teamsAvailableTo(userId: number, email: string | null): Promise<boolean>;
    captureSeatForBilling(userId: number): Promise<unknown | null>;
    emitSeatDeleted(seat: unknown): void;
    forgetSeat(seat: unknown): Promise<void>;
    recordPasswordSelfChange(userId: number): Promise<void>;
}
