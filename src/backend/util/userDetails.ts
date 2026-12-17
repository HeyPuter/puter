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

import { createHash } from 'node:crypto';
import type { OIDCService } from '../services/auth/OIDCService.js';
import type { SystemKVStore } from '../stores/systemKv/SystemKVStore.js';
import type { OrgSeatRow, TeamStoreContract } from '../core/teams.js';
import type { UserRow } from '../stores/user/UserStore.js';
import type { IConfig } from '../types.js';
import {
    cardFallbackDepsFrom,
    isCardFallbackEligible,
    type CardFallbackClients,
} from './cardFallback.js';
import { phoneLastDigits } from './phone.js';
import { resolveRevalidateUrl } from './revalidateUrl.js';
import { isEmailGateLast, isPhoneOnFileStep } from './verificationOrder.js';

export interface UserDetailsDeps {
    config: IConfig;
    clients: CardFallbackClients;
    stores: {
        kv: Pick<SystemKVStore, 'get'>;
        team?: Pick<TeamStoreContract, 'getOrgSeat' | 'requiresTwoFactor'>;
    };
    services: { oidc: Pick<OIDCService, 'getLinkedProviderForUser'> };
}

// Allowlist of `config.feature_flags` keys the client may read. Anything not
// listed stays server-side, so internal flags cannot leak by accident.
const CLIENT_VISIBLE_FEATURE_FLAGS: ReadonlySet<string> = new Set([
    'create_shortcut',
    'download_directory',
    'prompt_user_when_navigation_away_from_puter',
]);

// Credentials and single-use tokens a user row (or its `metadata`) can hold.
const SECRET_KEYS = [
    'password',
    'tmp_password',
    'pass_recovery_token',
    'email_confirm_code',
    'email_confirm_token',
    'change_email_confirm_token',
    'otp_secret',
    'otp_recovery_codes',
] as const;

// Keys that must never leave the server, whoever put them on a payload: the
// secrets above, the payment/phone identifiers used for verification, the
// network identity recorded at signup, and anti-abuse bookkeeping. The
// `requires_*_verification` flags stay; the GUI acts on them.
const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
    ...SECRET_KEYS,
    'card_fingerprint',
    'phone',
    'clean_email',
    'signup_ip',
    'signup_ip_forwarded',
    'signup_user_agent',
    'signup_tls_fingerprint',
    'signup_origin',
    'signup_server',
    'audit_metadata',
    'emailStream',
]);

/**
 * Delete every sensitive key at any depth (`metadata` is nested). Depth-limited
 * and cycle-safe. Runs last over a whole payload.
 */
export const scrubSensitive = (
    value: unknown,
    seen: Set<object> = new Set(),
    depth = 0,
): void => {
    if (depth > 8 || value === null || typeof value !== 'object') return;
    if (seen.has(value as object)) return;
    seen.add(value as object);

    if (Array.isArray(value)) {
        for (const entry of value) scrubSensitive(entry, seen, depth + 1);
        return;
    }

    for (const key of Object.keys(value as Record<string, unknown>)) {
        if (SENSITIVE_KEYS.has(key)) {
            delete (value as Record<string, unknown>)[key];
            continue;
        }
        scrubSensitive(
            (value as Record<string, unknown>)[key],
            seen,
            depth + 1,
        );
    }
};

/**
 * A copy of the row without its credentials and single-use tokens (top level
 * and in `metadata`), for code outside the auth path. `hasPassword` stands in
 * for the hash, as on an actor's copy.
 */
export const withoutSecrets = (
    user: UserRow,
): UserRow & { hasPassword: boolean } => {
    const copy: Record<string, unknown> = {
        ...user,
        hasPassword: user.password != null,
    };
    for (const key of SECRET_KEYS) delete copy[key];
    if (user.metadata && typeof user.metadata === 'object') {
        const metadata: Record<string, unknown> = { ...user.metadata };
        for (const key of SECRET_KEYS) delete metadata[key];
        copy.metadata = metadata;
    }
    return copy as UserRow & { hasPassword: boolean };
};

/**
 * A short tag of the stored password hash. Any password replacement changes it
 * (a new hash has a new salt), and it reveals nothing usable. Null without
 * one.
 */
export const passwordTag = (user: { password?: unknown }): string | null =>
    typeof user.password === 'string' && user.password
        ? createHash('sha256').update(user.password).digest('hex').slice(0, 16)
        : null;

/**
 * A temp account has neither a password nor an email. Reads `hasPassword` (an
 * actor's copy, where `password` is stripped) before `password`. With
 * `blankIsMissing`, an empty string counts as missing too.
 */
export const isTemporaryAccount = (
    user: { password?: unknown; hasPassword?: boolean; email?: unknown },
    { blankIsMissing = false }: { blankIsMissing?: boolean } = {},
): boolean => {
    const missing = (value: unknown) =>
        blankIsMissing ? !value : value == null;
    return (
        !(user.hasPassword ?? !missing(user.password)) && missing(user.email)
    );
};

// SQL datetimes go out as unix seconds; unparseable values are dropped.
export const toUnixSeconds = (value: unknown): number | undefined => {
    if (!value) return undefined;
    const ms = new Date(value as string | number | Date).getTime();
    return Number.isNaN(ms) ? undefined : Math.round(ms / 1000);
};

/**
 * The account as the client keeps it in `window.user`: what `/whoami` answers
 * and what a sign-in hands back. `isUser` false (an app acting for the user)
 * leaves out the desktop-only parts; trimming fields an app may not see is the
 * caller's job. Not scrubbed: run `scrubSensitive` on the final payload.
 */
export async function buildUserDetails(
    user: UserRow & { hasPassword?: boolean },
    deps: UserDetailsDeps,
    opts: {
        isUser: boolean;
        /** The account's team seat when the caller already started the lookup. */
        orgSeat?: OrgSeatRow | null | Promise<OrgSeatRow | null | undefined>;
    },
): Promise<Record<string, unknown>> {
    const { config, clients, stores, services } = deps;
    const { isUser } = opts;
    // An actor's copy of the row carries `hasPassword` instead of the hash.
    const oidcOnly =
        user.hasPassword === undefined
            ? user.password === null
            : !user.hasPassword;

    // Non-boolean values (e.g. `"true"`) are coerced so the client never has
    // to guess.
    const feature_flags: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(config.feature_flags ?? {})) {
        if (CLIENT_VISIBLE_FEATURE_FLAGS.has(k)) feature_flags[k] = Boolean(v);
    }

    // Deep-copied (it is decoded JSON) so a scrub edits the payload and not
    // the cached UserRow.
    const metadata = user.metadata
        ? structuredClone(user.metadata)
        : user.metadata;

    const details: Record<string, unknown> = {
        username: user.username,
        uuid: user.uuid,
        email: user.email,
        unconfirmed_email: user.email,
        email_confirmed: user.email_confirmed || user.username === 'admin',
        requires_email_confirmation: user.requires_email_confirmation,
        // The phone number itself is deliberately absent: nothing on the
        // client reads it. Only the verification flag ships.
        requires_phone_verification: user.requires_phone_verification,
        // The last two digits of a number the owner has to prove again, so the
        // client can say where the code goes.
        phone_on_file:
            isUser && isPhoneOnFileStep(user)
                ? phoneLastDigits(String(user.phone))
                : null,
        requires_card_verification: user.requires_card_verification,
        // Card and phone come before email for this account.
        email_gate_last: isEmailGateLast(user),
        // A seat reaches nothing until it replaces its admin's password.
        requires_password_change: user.requires_password_change,
        // The SMS-to-card escape hatch. It ships here because by the time the
        // fallback opens, /send-confirm-phone is past its own rate limit and
        // can no longer say so. Costs no KV read unless the account is
        // phone-gated.
        card_fallback_available: isUser
            ? await isCardFallbackEligible(
                  config,
                  user,
                  async (key) => (await stores.kv.get({ key })).res,
                  cardFallbackDepsFrom(clients),
              )
            : false,
        is_temp: oidcOnly && user.email === null,
        is_user_token: true,
        // Null until the account asks for a code; never minted here.
        referral_code: user.referral_code,
        oidc_only: oidcOnly,
        otp: !!user.otp_enabled,
        email_notifications: isUser ? !user.unsubscribed : undefined,
        feature_flags,
        created_ts: toUnixSeconds(user.timestamp),
        metadata,
    };

    const revalidateUrl = async () =>
        oidcOnly
            ? resolveRevalidateUrl(user, {
                  config,
                  event: clients.event,
                  oidc: services.oidc,
              })
            : null;
    // The team that pays for the account; every seat restriction keys on it.
    const orgSeat = async () => {
        if (!isUser || config.teams_enabled !== true) return null;
        try {
            if (opts.orgSeat !== undefined) return { seat: await opts.orgSeat };
            return { seat: await stores.team?.getOrgSeat(user.id) };
        } catch (error) {
            return { error };
        }
    };
    // A team holds the account to 2FA and it has none: until it does, the
    // server refuses most of what the client asks for.
    const requires2faSetup = async () => {
        if (!isUser || config.teams_enabled !== true || user.otp_enabled)
            return false;
        try {
            return (await stores.team?.requiresTwoFactor(user.id)) === true;
        } catch (error) {
            console.warn('[user-details] 2FA rule lookup failed:', error);
            return false;
        }
    };
    // Independent and each best-effort, so read together; the results land
    // below in the order the payload has always listed them.
    const [oidcRevalidateUrl, team, mustSetUp2fa] = await Promise.all([
        revalidateUrl(),
        orgSeat(),
        requires2faSetup(),
    ]);

    if (oidcRevalidateUrl) {
        details.oidc_revalidate_url = oidcRevalidateUrl;
    }

    if (isUser) {
        const directories: Record<string, unknown> = {};
        const nameToProp: Record<string, string> = {
            desktop_uuid: `/${user.username}/Desktop`,
            appdata_uuid: `/${user.username}/AppData`,
            documents_uuid: `/${user.username}/Documents`,
            pictures_uuid: `/${user.username}/Pictures`,
            videos_uuid: `/${user.username}/Videos`,
            trash_uuid: `/${user.username}/Trash`,
        };
        for (const k in nameToProp) {
            directories[nameToProp[k]] = user[k];
        }
        details.directories = directories;
    }

    if (team) {
        if ('error' in team) {
            console.warn('[user-details] team lookup failed:', team.error);
        } else if (team.seat) {
            details.team = {
                uid: team.seat.team_uid,
                name: team.seat.team_name ?? null,
                role: team.seat.role ?? 'member',
            };
        }
    }

    if (mustSetUp2fa) details.requires2faSetup = true;

    const lastActivityTs = toUnixSeconds(user.last_activity_ts);
    if (lastActivityTs !== undefined) {
        details.last_activity_ts = lastActivityTs;
    }

    return details;
}
