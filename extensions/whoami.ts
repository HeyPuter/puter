import { Context } from '@heyputer/backend/src/core';
import { isPlainUserActor } from '@heyputer/backend/src/core/actor.js';
import {
    readTeamLimits,
    readTeamStanding,
} from '@heyputer/backend/src/core/teamPolicy.js';
import type {
    OrgSeatRow,
    TeamPolicy,
    TeamStanding,
} from '@heyputer/backend/src/core/teams.js';
import { storesContainers } from '@heyputer/backend/src/exports.js';
import { extension } from '@heyputer/backend/src/extensions';
import { puterEmailAddressesOf } from '@heyputer/backend/src/services/email/mailbox.js';
import {
    buildUserDetails,
    scrubSensitive,
} from '@heyputer/backend/src/util/userDetails.js';
import type { UserRow } from '@heyputer/backend/src/stores/user/UserStore.js';
import type { Request, Response } from 'express';
import TimeAgo from 'javascript-time-ago';
import localeEn from 'javascript-time-ago/locale/en';

const stores = extension.import('store');
const services = extension.import('service');
const clients = extension.import('client');

const timeago = (() => {
    TimeAgo.addDefaultLocale(localeEn);
    return new TimeAgo('en-US');
})();

// What every app actor may receive from `whoami.details` listeners. Anything
// else a listener adds describes the account, and ships to an app only when the
// listener names it in the event's `app.visibleKeys`.
const APP_VISIBLE_LISTENER_KEYS: ReadonlySet<string> = new Set([
    'subscribed',
    'paid_storage',
]);

/**
 * What the account is to its teams; null when teams is off, undefined when the
 * read failed.
 */
const readStanding = async (
    userId: number,
): Promise<TeamStanding | null | undefined> => {
    if (extension.config.teams_enabled !== true) return null;
    try {
        if (!stores.team) return undefined;
        return await readTeamStanding(userId, stores.team);
    } catch (error) {
        console.warn('[whoami] team lookup failed:', error);
        return undefined;
    }
};

/**
 * What the account's team lets it do, and which team that is; undefined for no
 * seat or owner, or a failed read. An app learns which features are off, not
 * which apps the team picked or which team it is.
 */
const readOwnPolicy = async (
    userId: number,
    isUser: boolean,
): Promise<
    { policy: Partial<TeamPolicy>; teamUid: string | null } | undefined
> => {
    try {
        // Not the imported `stores`, where an absent store looks present.
        const { policy, teamUid } = await readTeamLimits(
            userId,
            storesContainers,
        );
        if (!policy) return undefined;
        if (isUser) return { policy, teamUid };
        const { apps: _, ...features } = policy;
        return { policy: features, teamUid: null };
    } catch (error) {
        console.warn('[whoami] team policy lookup failed:', error);
        return undefined;
    }
};

/**
 * The address mail sent in the account's name should use. A seat's email is its
 * team's claim, so a seat sends as its own Puter mailbox; any other account as
 * its email, once confirmed.
 */
const senderEmailOf = (
    user: UserRow,
    seat: OrgSeatRow | null,
): string | null => {
    if (seat) return puterEmailAddressesOf(user.username)[0];
    return user.email_confirmed && user.email ? user.email : null;
};

export const handleWhoami = async (
    req: Request,
    res: Response,
): Promise<void> => {
    const actor = Context.get('actor');
    if (!actor?.user?.id) {
        res.status(401).json({ error: 'Authentication required' });
        return;
    }

    const isUser = !actor.effectiveApp;
    const canReadEmail = async (uuid: unknown) => {
        try {
            return await services.permission.check(
                actor,
                `user:${uuid}:email:read`,
            );
        } catch {
            return false;
        }
    };
    // Started beside the row read: the actor carries the row's uuid.
    const emailCheck = isUser
        ? Promise.resolve(true)
        : canReadEmail(actor.user.uuid);
    const userStanding = isUser ? readStanding(actor.user.id) : null;
    // Token auth loaded this request's row already; `hasPassword` marks an
    // actor built from it.
    const user =
        actor.user.hasPassword === undefined
            ? await stores.user.getById(actor.user.id)
            : (actor.user as UserRow & { hasPassword: boolean });
    if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
    }

    const emailReadable =
        isUser || user.uuid === actor.user.uuid
            ? emailCheck
            : canReadEmail(user.uuid);
    const standingRead =
        userStanding ??
        emailReadable.then((readable) =>
            readable ? readStanding(user.id) : undefined,
        );
    const [details, standing] = await Promise.all([
        buildUserDetails(
            user,
            { config: extension.config, clients, stores, services },
            { isUser, standing: userStanding ?? undefined },
        ),
        standingRead,
    ]);
    if (standing !== undefined) {
        const senderEmail = senderEmailOf(user, standing?.seat ?? null);
        if (senderEmail) details.senderEmail = senderEmail;
    }
    const own = await readOwnPolicy(user.id, isUser);
    if (own) {
        details.teamPolicy = own.policy;
        // `team` is the seat's team; an owner's policy names its team here.
        if (own.teamUid) details.teamPolicyTeamUid = own.teamUid;
    }
    details.human_readable_age = user.timestamp
        ? timeago.format(new Date(user.timestamp as string))
        : null;

    // Strip sensitive fields for app actors
    if (!isUser) {
        if (!(await emailReadable)) {
            delete details.email;
            delete details.unconfirmed_email;
        }
        delete details.human_readable_age;
        delete details.created_ts;
        delete details.is_user_token;
        delete details.metadata;
        // An app has no business reading the code its user earns credit with.
        delete details.referral_code;
    }

    // Only a session can act on it.
    if (!isPlainUserActor(actor)) delete details.requires2faSetup;

    const app = actor.effectiveApp;
    if (app) {
        details.app_name = app.uid;
    }

    // A key core left undefined isn't built, so a listener can't fill it for an app.
    const builtKeys = isUser
        ? null
        : new Set(
              Object.keys(details).filter((key) => details[key] !== undefined),
          );
    const visibleKeys = new Set(APP_VISIBLE_LISTENER_KEYS);
    try {
        await clients.event.emitAndWait(
            'whoami.details',
            {
                user,
                details,
                isUser,
                standing,
                ...(app ? { app: { uid: app.uid, visibleKeys } } : {}),
            },
            {},
        );
    } catch {
        /* best-effort */
    }
    if (builtKeys) {
        for (const key of Object.keys(details)) {
            if (!builtKeys.has(key) && !visibleKeys.has(key)) {
                delete details[key];
            }
        }
    }

    const subscription = details.subscription as
        | { offering?: Record<string, unknown> }
        | undefined;
    if (subscription?.offering) {
        delete subscription.offering.group;
        delete subscription.offering.benefits;
        delete subscription.offering.price_id;
    }

    // Last word on what ships, after every listener has had its say.
    scrubSensitive(details);

    res.json(details);
};

extension.get(
    '/whoami',
    {
        subdomain: 'api',
        requireAuth: true,
        allowUnconfirmed: true,
        // The GUI polls this, and each call fans out to every `whoami`
        // event listener — so it costs more than the response suggests.
        //
        // It is also the call everything else leans on to find out who it is
        // talking to, so it rides along with unrelated work rather than
        // arriving at its own pace: the ceiling has to clear whatever the
        // busiest session is doing, not what a person clicks.
        rateLimit: {
            scope: 'whoami',
            limit: 1_800,
            window: 60_000,
            key: 'user',
        },
    },
    handleWhoami,
);
