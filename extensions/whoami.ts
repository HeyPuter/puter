import { Context } from '@heyputer/backend/src/core';
import type { OrgSeatRow } from '@heyputer/backend/src/core/teams.js';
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

// What an app actor may receive from `whoami.details` listeners. Anything
// else a listener adds describes the account, and only ships to user actors.
const APP_VISIBLE_LISTENER_KEYS: ReadonlySet<string> = new Set([
    'subscribed',
    'paid_storage',
]);

/**
 * The account's team seat; null when teams is off, undefined when the read
 * failed.
 */
const readOrgSeat = async (
    userId: number,
): Promise<OrgSeatRow | null | undefined> => {
    if (extension.config.teams_enabled !== true || !stores.team) return null;
    try {
        return await stores.team.getOrgSeat(userId);
    } catch {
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
    emailConfirmed: boolean,
    seat: OrgSeatRow | null,
): string | null => {
    if (seat) return puterEmailAddressesOf(user.username)[0];
    return emailConfirmed && user.email ? user.email : null;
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
    const emailCheck = isUser ? null : canReadEmail(actor.user.uuid);
    // senderEmail ships with the email, so an app's seat read waits on that
    // grant; most app calls hold none and never make it.
    const userId = actor.user.id;
    const seatRead = emailCheck
        ? emailCheck.then((readable) => (readable ? readOrgSeat(userId) : null))
        : readOrgSeat(userId);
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

    const seat = await seatRead;
    const details = await buildUserDetails(
        user,
        { config: extension.config, clients, stores, services },
        { isUser, ...(isUser && seat !== undefined ? { orgSeat: seat } : {}) },
    );
    if (seat !== undefined) {
        const senderEmail = senderEmailOf(
            user,
            Boolean(details.email_confirmed),
            seat,
        );
        if (senderEmail) details.senderEmail = senderEmail;
    }
    details.human_readable_age = user.timestamp
        ? timeago.format(new Date(user.timestamp as string))
        : null;

    // Strip sensitive fields for app actors
    if (!isUser) {
        const emailReadable = await (user.uuid === actor.user.uuid
            ? emailCheck
            : canReadEmail(user.uuid));
        if (!emailReadable) {
            delete details.email;
            delete details.unconfirmed_email;
            delete details.senderEmail;
        }
        delete details.human_readable_age;
        delete details.created_ts;
        delete details.is_user_token;
        delete details.metadata;
        // An app has no business reading the code its user earns credit with.
        delete details.referral_code;
    }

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
    try {
        await clients.event.emitAndWait(
            'whoami.details',
            { user, details, isUser },
            {},
        );
    } catch {
        /* best-effort */
    }
    if (builtKeys) {
        for (const key of Object.keys(details)) {
            if (!builtKeys.has(key) && !APP_VISIBLE_LISTENER_KEYS.has(key)) {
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
