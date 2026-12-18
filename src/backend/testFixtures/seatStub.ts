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

import { onTestFinished } from 'vitest';

import type { EventClient } from '../clients/event/EventClient.js';
import type { EventMap } from '../clients/event/types.js';

import { TEAM_FEATURE_NAMES } from '../core/teamFeatures.js';
import type {
    OrgSeatRow,
    TeamPolicy,
    TeamRole,
    TeamServiceContract,
    TeamStoreContract,
} from '../core/teams.js';

/**
 * Teams is optional, so core cannot build a real seat to test the rules that
 * refuse one. This answers the contract instead, which is all those rules
 * read.
 */
export interface SeatStubOptions {
    /** Whether the seat's team demands a second factor. */
    require2fa?: boolean;
    teamUid?: string;
    teamName?: string | null;
    /** What the team lets the seats do, if it limits them at all. */
    policy?: Partial<TeamPolicy>;
    /** Whether another account is in the team too. */
    members?: number[];
    role?: TeamRole;
    ownerUserId?: number;
    /**
     * What the stub answers `email.holder` with for its seats: `release` by
     * default, as Teams does for a seat's unconfirmed address.
     */
    addressAnswer?: 'held' | 'release';
}

interface Registries {
    stores: Record<string, unknown>;
    services: Record<string, unknown>;
    /**
     * Absent in unit tests that pass bare stores; no address is asked about
     * there.
     */
    clients?: { event: EventClient };
}

/** Installs the stub for `seatUserIds`; call the result to put it back. */
export const installSeatStub = (
    server: Registries,
    seatUserIds: number[],
    opts: SeatStubOptions = {},
): (() => void) => {
    const seats = new Set(seatUserIds);
    const previousStore = server.stores.team;
    const previousService = server.services.team;

    const seatFor = (userId: number): OrgSeatRow | null =>
        seats.has(userId)
            ? ({
                  id: userId,
                  user_id: userId,
                  uuid: `seat-${userId}`,
                  username: `seat-${userId}`,
                  team_uid: opts.teamUid ?? 'team-stub',
                  team_name: opts.teamName ?? 'Acme',
                  owner_user_id: opts.ownerUserId ?? 0,
                  require_2fa: opts.require2fa ? 1 : 0,
                  role: opts.role ?? null,
              } as OrgSeatRow)
            : null;

    const storeStub: TeamStoreContract = {
        standingOf: async (userId: number) => ({
            seat: seatFor(userId),
            requires2fa: opts.require2fa === true && seats.has(userId),
        }),
        getOrgSeat: async (userId: number) => seatFor(userId),
        isMember: async (_teamUid, userId) =>
            (opts.members ?? []).includes(userId),
        getByUid: async () => null,
        getByHandle: async () => null,
        getByIdIncludingDeleted: async () => null,
        getByIdsIncludingDeleted: async () => new Map(),
        listGroupIdsForUser: async () => [],
        listMemberIdsByGroupId: async () => [],
        memberIdsAmong: async () => [],
        countOwned: async () => 0,
        countOwnedTeamsWithAccounts: async () => 0,
    };
    server.stores.team = storeStub;
    const serviceStub: TeamServiceContract = {
        teamsAvailableTo: async () => false,
        captureSeatForBilling: async () => null,
        emitSeatDeleted: () => undefined,
        forgetSeat: async () => undefined,
        recordPasswordSelfChange: async () => undefined,
    };
    server.services.team = serviceStub;
    const answerHolder = (_key: string, data: EventMap['email.holder']) => {
        if (seats.has(data.userId) && data.answer !== 'held')
            data.answer = opts.addressAnswer ?? 'release';
    };
    server.clients?.event.on('email.holder', answerHolder);
    const previousPolicies = server.stores.teamPolicies;
    if (opts.policy) {
        // Read each time: a test may change the policy it passed.
        const effectiveFor = async () => ({
            ...Object.fromEntries(
                TEAM_FEATURE_NAMES.map((name) => [name, true]),
            ),
            sharing: 'on',
            publicLinks: true,
            apps: { mode: 'all', uids: [] as string[] },
            ...opts.policy,
        });
        server.stores.teamPolicies = { enabled: true, effectiveFor };
    }

    // Deleted rather than set undefined: shutdown walks the registry values.
    const restore = () => {
        if (previousStore === undefined) delete server.stores.team;
        else server.stores.team = previousStore;
        if (previousService === undefined) delete server.services.team;
        else server.services.team = previousService;
        if (previousPolicies === undefined) delete server.stores.teamPolicies;
        else server.stores.teamPolicies = previousPolicies;
        server.clients?.event.off('email.holder', answerHolder);
    };
    // Put back when the test ends, so a caller need not unwind it.
    onTestFinished(restore);
    return restore;
};
