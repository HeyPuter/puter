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

import type { Actor } from './actor';
import { Context } from './context';
import { HttpError, isHttpError } from './http/HttpError';
import './http/expressAugmentation';
import { TEAM_FEATURES, type TeamFeature } from './teamFeatures';
import type {
    PolicySubject,
    TeamPolicy,
    TeamPolicyStoreContract,
    TeamStanding,
    TeamStoreContract,
} from './teams';

/** Apps the desktop can't work without, by name. No team blocks them. */
export const ALWAYS_ALLOWED_APPS: ReadonlySet<string> = new Set([
    'explorer',
    'trash',
    'editor',
    'code',
    'viewer',
    'pdf',
    'player',
]);

/** The stores the checks read; each is absent where teams are. */
export interface TeamPolicyStores {
    team?: Pick<TeamStoreContract, 'standingOf'>;
    teamPolicies?: TeamPolicyStoreContract;
    app?: { getByUid(uid: string): Promise<{ name?: unknown } | null> };
}

type PolicyActor = Pick<Actor, 'system'> & { user?: { id?: number } };

/** What this request already read, by user id; undefined outside of one. */
const alreadyRead = () => {
    const req = Context.get('req');
    return req && (req.teamLimits ??= new Map());
};

/** The account's standing, read once per request however many checks ask. */
export const readTeamStanding = async (
    userId: number,
    team: Pick<TeamStoreContract, 'standingOf'>,
): Promise<TeamStanding> => {
    const known = alreadyRead();
    const found = known?.get(userId);
    if (found) return found;
    const standing = await team.standingOf(userId);
    known?.set(userId, standing);
    return standing;
};

const unavailable = (cause: unknown) =>
    new HttpError(
        503,
        'Could not check what your team allows. Please try again.',
        { legacyCode: 'team_policy_unavailable', cause },
    );

/**
 * Whose policy holds an account: the team it is a seat of, else the oldest live
 * team it owns. Null for an account that is neither.
 */
export const policySubjectOf = (
    userId: number,
    { seat, owns }: TeamStanding,
): PolicySubject | null => {
    if (seat) return seat;
    const teamUid = owns?.[0];
    return teamUid
        ? { team_uid: teamUid, user_id: userId, role: 'owner' }
        : null;
};

/** An account's standing and the policy it is held to, null for none. */
export interface TeamLimits extends TeamStanding {
    /** The team `policy` is from. */
    teamUid: string | null;
    policy: TeamPolicy | null;
}

const NO_LIMITS: TeamLimits = {
    seat: null,
    requires2fa: false,
    teamUid: null,
    policy: null,
};

/**
 * What a team lets this account do, nothing for an account that is neither a
 * seat nor an owner. A policy that can't be read is a 503, never an unlimited
 * account. `known` is the standing, where the caller already read it.
 */
export const readTeamLimits = async (
    userId: number | undefined,
    stores: TeamPolicyStores,
    known?: TeamStanding,
): Promise<TeamLimits> => {
    if (!stores.teamPolicies?.enabled || !stores.team) return NO_LIMITS;
    if (typeof userId !== 'number') return NO_LIMITS;
    try {
        const standing = known ?? (await readTeamStanding(userId, stores.team));
        const subject = policySubjectOf(userId, standing);
        if (!subject) return { ...standing, teamUid: null, policy: null };
        const read = alreadyRead();
        const policy =
            read?.get(userId)?.policy ??
            (await stores.teamPolicies.effectiveFor(subject));
        const limits = { ...standing, teamUid: subject.team_uid, policy };
        read?.set(userId, limits);
        return limits;
    } catch (err) {
        throw unavailable(err);
    }
};

const limitsOf = (
    actor: PolicyActor | undefined | null,
    stores: TeamPolicyStores,
    known?: TeamStanding,
): Promise<TeamLimits> =>
    readTeamLimits(actor?.system ? undefined : actor?.user?.id, stores, known);

const featureDisabled = (feature: string, message: string) =>
    new HttpError(403, message, {
        legacyCode: 'team_feature_disabled',
        fields: { feature },
    });

/** Refuses when the actor's team has turned `feature` off for it. */
export const assertTeamFeature = async (
    actor: PolicyActor | undefined | null,
    feature: TeamFeature,
    stores: TeamPolicyStores,
    known?: TeamStanding,
): Promise<void> => {
    const { policy } = await limitsOf(actor, stores, known);
    if (policy && !policy[feature])
        throw featureDisabled(feature, TEAM_FEATURES[feature].refusal);
};

/** Who a new share is for. Whoever has no account yet is outside the team. */
export type ShareAudience =
    | { kind: 'user'; userId: number }
    | { kind: 'team'; teamUid: string }
    | { kind: 'outside' }
    | { kind: 'link' };

/** Refuses a share the actor's team doesn't let it make. */
export const assertTeamSharing = async (
    actor: PolicyActor | undefined | null,
    audience: ShareAudience,
    stores: TeamPolicyStores & { team?: Pick<TeamStoreContract, 'isMember'> },
): Promise<void> => {
    const { teamUid, policy } = await limitsOf(actor, stores);
    if (!teamUid || !policy) return;
    if (policy.sharing === 'off')
        throw featureDisabled('sharing', 'Your team has turned off sharing.');
    if (audience.kind === 'link' && !policy.publicLinks)
        throw featureDisabled(
            'publicLinks',
            'Your team has turned off sharing with a link.',
        );
    if (policy.sharing === 'on') return;

    if (audience.kind === 'team' && audience.teamUid === teamUid) return;
    if (
        audience.kind === 'user' &&
        (await stores.team!.isMember(teamUid, audience.userId))
    )
        return;
    throw featureDisabled(
        'sharing',
        'Your team only allows sharing with people in the team.',
    );
};

/**
 * Whether what an account opened to everyone, its public folder or a link that
 * needs no account, may be read: its team must let it share with anyone, by
 * link too. Throws when the policy can't be read.
 */
export const readTeamPublicAccess = async (
    ownerId: number,
    stores: TeamPolicyStores,
): Promise<boolean> => {
    const { policy } = await readTeamLimits(ownerId, stores);
    return !policy || (policy.sharing === 'on' && policy.publicLinks);
};

/** The same, where a policy that can't be read closes it. */
export const teamAllowsPublicAccess = async (
    ownerId: number,
    stores: TeamPolicyStores,
): Promise<boolean> => {
    try {
        return await readTeamPublicAccess(ownerId, stores);
    } catch (err) {
        console.warn('[acl] public access closed, team policy unread:', err);
        return false;
    }
};

/**
 * Whether a policy lets this app run. Null is an account nothing limits. Only
 * an app about to be refused is looked up, to spare the ones the desktop
 * needs.
 */
export const teamAllowsApp = async (
    policy: TeamPolicy | null,
    appUid: string,
    stores: TeamPolicyStores,
): Promise<boolean> => {
    if (!policy || policy.apps.mode === 'all') return true;
    const listed = policy.apps.uids.includes(appUid);
    if (listed === (policy.apps.mode === 'allow')) return true;
    const name = (await stores.app?.getByUid(appUid))?.name;
    return typeof name === 'string' && ALWAYS_ALLOWED_APPS.has(name);
};

export const teamAppNotAllowed = (): HttpError =>
    new HttpError(403, 'Your team does not allow this app.', {
        legacyCode: 'team_app_not_allowed',
    });

/** Whether `err` is a refusal above, which says why to whoever is asking. */
export const isTeamRefusal = (err: unknown): err is HttpError =>
    isHttpError(err) &&
    (err.legacyCode === 'team_feature_disabled' ||
        err.legacyCode === 'team_app_not_allowed');

/** Refuses when the actor's team doesn't let it use the app. */
export const assertTeamApp = async (
    actor: PolicyActor | undefined | null,
    appUid: string,
    stores: TeamPolicyStores,
): Promise<void> => {
    const { policy } = await limitsOf(actor, stores);
    if (!(await teamAllowsApp(policy, appUid, stores)))
        throw teamAppNotAllowed();
};
