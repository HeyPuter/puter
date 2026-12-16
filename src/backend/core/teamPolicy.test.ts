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

import { describe, expect, it, vi } from 'vitest';
import { runWithContext } from './context.js';
import type { HttpError } from './http/HttpError.js';
import {
    assertTeamApp,
    assertTeamFeature,
    assertTeamSharing,
    isTeamRefusal,
    readTeamLimits,
} from './teamPolicy.js';
import type { OrgSeatRow, TeamPolicy } from './teams.js';

const SEAT_ID = 7;
const TEAM = 'team-1';

const stores = (policy: Partial<TeamPolicy> = {}) => ({
    team: {
        getOrgSeat: vi.fn(async (id: number) =>
            id === SEAT_ID
                ? ({ user_id: id, team_uid: TEAM, role: null } as OrgSeatRow)
                : null,
        ),
        isMember: vi.fn(async (_uid: string, id: number) => id === 8),
    },
    teamPolicies: {
        effectiveFor: vi.fn(
            async () =>
                ({
                    ai: true,
                    sharing: 'on',
                    publicLinks: true,
                    apps: { mode: 'all', uids: [] },
                    ...policy,
                }) as TeamPolicy,
        ),
    },
    app: {
        getByUid: vi.fn(async (uid: string) => ({
            name: uid === 'app-editor' ? 'editor' : 'other',
        })),
    },
});
const as = (id: number) => ({ user: { id } });

describe('team features', () => {
    it('refuses a seat, naming the feature, and nobody else', async () => {
        const off = stores({ ai: false });
        await expect(
            assertTeamFeature(as(SEAT_ID), 'ai', off),
        ).rejects.toMatchObject({
            statusCode: 403,
            legacyCode: 'team_feature_disabled',
            fields: { feature: 'ai' },
        });
        await assertTeamFeature(as(1), 'ai', off);
        await assertTeamFeature(undefined, 'ai', off);
        await assertTeamFeature({ ...as(SEAT_ID), system: true }, 'ai', off);
        expect(off.teamPolicies.effectiveFor).toHaveBeenCalledTimes(1);
    });

    it('reads nothing where nothing limits accounts', async () => {
        const { team } = stores();
        await assertTeamFeature(as(SEAT_ID), 'ai', { team });
        expect(team.getOrgSeat).not.toHaveBeenCalled();
    });

    it('reads the seat and its policy once per request', async () => {
        const all = stores();
        await runWithContext({ req: {} as never }, async () => {
            await assertTeamFeature(as(SEAT_ID), 'ai', all);
            await assertTeamApp(as(SEAT_ID), 'app-1', all);
            // Another account on the same request is not the first one.
            expect((await readTeamLimits(1, all)).policy).toBeNull();
        });
        expect(all.team.getOrgSeat).toHaveBeenCalledTimes(2);
        expect(all.teamPolicies.effectiveFor).toHaveBeenCalledTimes(1);
    });

    it('is a 503 when the policy can`t be read, not a refusal', async () => {
        const broken = stores();
        broken.teamPolicies.effectiveFor.mockRejectedValue(new Error('down'));
        await expect(
            assertTeamFeature(as(SEAT_ID), 'ai', broken),
        ).rejects.toSatisfy(
            (err: HttpError) =>
                err.statusCode === 503 &&
                err.legacyCode === 'team_policy_unavailable' &&
                !isTeamRefusal(err),
        );
    });
});

describe('team sharing', () => {
    const tryShare = async (
        policy: Partial<TeamPolicy>,
        audience: Parameters<typeof assertTeamSharing>[1],
    ) => {
        try {
            await assertTeamSharing(as(SEAT_ID), audience, stores(policy));
            return 'ok';
        } catch (err) {
            expect(isTeamRefusal(err)).toBe(true);
            return (err as { fields: { feature: string } }).fields.feature;
        }
    };

    it.each([
        ['on', true, ['ok', 'ok', 'ok', 'ok', 'ok', 'ok']],
        ['on', false, ['ok', 'ok', 'ok', 'ok', 'ok', 'publicLinks']],
        [
            'team',
            true,
            ['ok', 'sharing', 'ok', 'sharing', 'sharing', 'sharing'],
        ],
        ['off', true, Array(6).fill('sharing')],
    ] as const)('%s, links %s', async (sharing, publicLinks, expected) => {
        const audiences = [
            { kind: 'user', userId: 8 },
            { kind: 'user', userId: 9 },
            { kind: 'team', teamUid: TEAM },
            { kind: 'team', teamUid: 'team-2' },
            { kind: 'outside' },
            { kind: 'link' },
        ] as const;
        const results = [];
        for (const audience of audiences)
            results.push(await tryShare({ sharing, publicLinks }, audience));
        expect(results).toEqual(expected);
    });
});

describe('team apps', () => {
    const allows = async (apps: TeamPolicy['apps'], uid: string) => {
        try {
            await assertTeamApp(as(SEAT_ID), uid, stores({ apps }));
            return true;
        } catch (err) {
            expect(err).toMatchObject({ legacyCode: 'team_app_not_allowed' });
            return false;
        }
    };

    it('lets only listed apps run, or all but those', async () => {
        const uids = ['app-1'];
        expect(await allows({ mode: 'allow', uids }, 'app-1')).toBe(true);
        expect(await allows({ mode: 'allow', uids }, 'app-2')).toBe(false);
        expect(await allows({ mode: 'block', uids }, 'app-1')).toBe(false);
        expect(await allows({ mode: 'block', uids }, 'app-2')).toBe(true);
        expect(await allows({ mode: 'all', uids }, 'app-2')).toBe(true);
    });

    it('spares the apps the desktop needs', async () => {
        for (const mode of ['allow', 'block'] as const)
            expect(
                await allows(
                    { mode, uids: mode === 'block' ? ['app-editor'] : [] },
                    'app-editor',
                ),
            ).toBe(true);
    });
});
