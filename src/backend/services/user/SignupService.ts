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

import type { Request } from 'express';
import { v4 as uuidv4 } from 'uuid';
import type {
    EmailValidateSource,
    EventMap,
    EventMetadata,
} from '../../clients/event/types.js';
import { HttpError } from '../../core/http/HttpError.js';
import {
    hasVerifiedCard,
    hasVerifiedPhone,
} from '../../core/http/middleware/gates.js';
import type { UserRow } from '../../stores/user/UserStore.js';
import {
    fitsUserEmail,
    isOwnedEmailConflict,
} from '../../stores/user/UserStore.js';
import {
    generateEmailConfirmCode,
    hashPassword,
} from '../../util/credentials.js';
import { cleanEmail, isBlockedEmail } from '../../util/email.js';
import { isPuterEmailAddress } from '../email/mailbox.js';
import {
    bonusCodeInvalidError,
    checkSignupBonus,
    validateSignupBonus,
} from '../../util/signupBonus.js';
import { requestIp } from '../../util/requestIp.js';
import { isUsernameTaken } from '../../util/username.js';
import { isTemporaryAccount } from '../../util/userDetails.js';
import { isEmailGateLast } from '../../util/verificationOrder.js';
import {
    generateDefaultFsentries,
    promoteToVerifiedGroup,
    provisionUser,
} from '../../util/userProvisioning.js';
import { PuterService } from '../types.js';

const emailTaken = () =>
    new HttpError(
        400,
        'This email already exists in our database. Please use another one.',
        { legacyCode: 'bad_request' },
    );

/** How another account may treat an address its holder has; see `holderAnswer`. */
export type EmailHolderAnswer = 'held' | 'release' | 'claimable';
type EmailHolder = Pick<
    UserRow,
    'id' | 'email' | 'email_confirmed' | 'password'
>;

const EMAIL_STREAM_NAME = /^[a-z0-9][a-z0-9:_-]{0,63}$/;

/** How long a mailed confirmation code is honored, from its latest send. */
const CONFIRMATION_CODE_TTL_SECONDS = 60 * 60;
const confirmationCodeSentKey = (userId: number): string =>
    `email-confirm-code-sent:${userId}`;

const emailStreamName = (value: unknown): string | null => {
    if (value == null) return null;
    if (typeof value === 'string' && EMAIL_STREAM_NAME.test(value)) {
        return value;
    }
    console.warn('[signup] ignored email_stream:', value);
    return null;
};

/** Where a confirmation email was sent from; names its failure alarm. */
export type ConfirmationEmailStage =
    | 'signup'
    | 'save-account'
    | 'resend'
    | 'deferred'
    | 'sign-in'
    | 'team';

/** What `puter.signup.validate` and the bonus hooks decided about a signup. */
export type SignupGateOutcome =
    | {
          verdict: 'allowed';
          reputation: number | null;
          requiresEmailConfirmation: boolean;
          requiresPhoneVerification: boolean;
          requiresCardVerification: boolean;
          /** Card and phone come before email (see `isEmailGateLast`). */
          emailGateLast: boolean;
          /** Stream the confirmation email is sent on; `null` for the default. */
          emailStream: string | null;
      }
    | { verdict: 'bonus_code_invalid' }
    | {
          verdict: 'blocked' | 'no_temp_user';
          message: string | null;
          code: string | null;
          requestCode?: string;
      };

type SignupAllowed = Extract<SignupGateOutcome, { verdict: 'allowed' }>;

type SignupRefusal = Extract<
    SignupGateOutcome,
    { verdict: 'blocked' | 'no_temp_user' }
>;

export interface SignupGateInput {
    req: Request;
    /** Set for signups that did not come through the signup form. */
    source?: 'oidc' | 'team_provision';
    data: Record<string, unknown>;
    email: string;
    isTemp: boolean;
    /** Omitted by sources that never collect one. */
    fingerprint?: string | null;
    bonusCode: string | null;
}

export interface SignupInput {
    req: Request;
    /** The request body as the validate hook sees it, temp defaults filled. */
    body: Record<string, unknown> & {
        username: string;
        email: string;
        password: string;
    };
    isTemp: boolean;
    fingerprint: string | null;
    bonusCode: string | null;
}

export interface SignupResult {
    user: UserRow;
    /** Whether the transport accepted a confirmation email sent at signup. */
    confirmationEmailSent?: boolean;
}

const OIDC_ONLY_MESSAGE =
    'New accounts can only be created with a sign-in provider right now.';

const signupRefusedError = (refusal: SignupRefusal): HttpError => {
    const { verdict, message, code, requestCode } = refusal;
    if (verdict === 'no_temp_user') {
        return new HttpError(
            403,
            message ?? 'Temporary accounts are disabled',
            { legacyCode: (code ?? 'must_login_or_signup') as never },
        );
    }
    // The trail id rides in the message so the existing signup-block UI
    // surfaces it as the Request Code.
    return new HttpError(
        403,
        (message ?? 'Signup blocked') +
            (requestCode ? ` Request Code: ${requestCode}` : ''),
        code ? { legacyCode: code as never } : {},
    );
};

/**
 * Account creation for every signup route (form, temp, OIDC) and email
 * confirmation for every confirmation route. Callers parse requests and set
 * cookies; the steps and the events listeners rely on live here.
 */
export class SignupService extends PuterService {
    /**
     * Puter mailbox addresses, the config blocklist (suffix match on the
     * cleaned address), then the `email.validate` hook. Throws 400 on
     * rejection. `context` tells listeners what the address is for.
     */
    async validateEmail(
        email: string,
        context: {
            source?: EmailValidateSource;
            user?: Pick<UserRow, 'id' | 'email'>;
        } = {},
    ): Promise<void> {
        this.#assertAddressAllowed(email);

        const validateEvent: EventMap['email.validate'] = {
            email: cleanEmail(email),
            source: context.source ?? null,
            user_id: context.user?.id ?? null,
            current_email: context.user?.email ?? null,
            allow: true,
            message: null,
        };
        // A gate that did not run is not a pass.
        const meta: EventMetadata = {};
        try {
            await this.clients.event?.emitAndWait(
                'email.validate',
                validateEvent,
                meta,
            );
        } catch (e) {
            console.warn('[email-validate] hook failed:', e);
            meta.listener_failed = true;
        }
        if (meta.listener_failed || !validateEvent.allow) {
            throw new HttpError(
                400,
                validateEvent.message ??
                    'This email cannot be used. Please try a different email address.',
                { legacyCode: 'bad_request' },
            );
        }
    }

    /** The address rules that need no lookup. */
    #assertAddressAllowed(email: string): void {
        if (!fitsUserEmail(email)) {
            throw new HttpError(400, 'Please enter a valid email address.', {
                legacyCode: 'bad_request',
                fields: { field: 'email' },
            });
        }
        // A Puter mailbox can't be an account's own email: it is reached
        // through an account in the first place.
        if (isPuterEmailAddress(email.trim())) {
            throw new HttpError(
                400,
                'A Puter email address cannot be used as your account email. Please use a different email address.',
                { legacyCode: 'email_not_allowed' as never },
            );
        }
        if (isBlockedEmail(email, this.config.blockedEmailDomains)) {
            throw new HttpError(400, 'This email is not allowed.', {
                legacyCode: 'email_not_allowed' as never,
            });
        }
    }

    /**
     * The signup methods extensions allow right now; a failing hook restricts
     * nothing.
     */
    async signupPolicy(): Promise<{
        oidcOnly: boolean;
        message: string | null;
    }> {
        const policy = { oidcOnly: false, message: null as string | null };
        try {
            await this.clients.event?.emitAndWait(
                'puter.signup.policy',
                policy,
                {},
            );
        } catch (e) {
            console.warn('[signup] policy hook failed:', e);
        }
        return {
            oidcOnly: policy.oidcOnly === true,
            message: typeof policy.message === 'string' ? policy.message : null,
        };
    }

    /**
     * What the signup policy refuses a form or temp signup with, or null while
     * they are open.
     */
    async #policyRefusal(isTemp: boolean): Promise<SignupRefusal | null> {
        const policy = await this.signupPolicy();
        if (!policy.oidcOnly) return null;
        // A refused temp signup sends the GUI to its signup window, which then
        // offers only the providers.
        return isTemp
            ? { verdict: 'no_temp_user', message: null, code: null }
            : {
                  verdict: 'blocked',
                  message: policy.message ?? OIDC_ONLY_MESSAGE,
                  code: 'signup_oidc_only',
              };
    }

    /**
     * Whether a form or temp signup may go on to the lookups in `signup`: the
     * signup policy, the address rules that need no lookup, then
     * `puter.signup.attempt` listeners. Throws the 4xx a refused signup answers
     * with.
     */
    async checkAttempt(
        req: Request,
        data: Record<string, unknown>,
        isTemp: boolean,
    ): Promise<void> {
        const refusal = await this.#policyRefusal(isTemp);
        if (refusal) throw signupRefusedError(refusal);
        if (!isTemp) this.#assertAddressAllowed(data.email as string);

        const event: EventMap['puter.signup.attempt'] = {
            req,
            ip: requestIp(req),
            data,
            allow: true,
            message: null,
            code: null,
        };
        // A check that could not run is not a check that passed.
        const meta: EventMetadata = {};
        try {
            await this.clients.event?.emitAndWait(
                'puter.signup.attempt',
                event,
                meta,
            );
        } catch (e) {
            console.warn('[signup] attempt hook failed:', e);
            meta.listener_failed = true;
        }
        if (meta.listener_failed || !event.allow) {
            throw signupRefusedError({
                verdict: 'blocked',
                message: event.message,
                code: event.code,
            });
        }
    }

    /**
     * The extension-owned verdict on a signup: a dead bonus code is refused
     * first (before `puter.signup.validate` records the attempt), then the
     * validate hook, then the bonus code's own requirements.
     */
    async runSignupGate(input: SignupGateInput): Promise<SignupGateOutcome> {
        const { req, email, isTemp, bonusCode } = input;
        const clientIp = requestIp(req);
        const fingerprint = input.fingerprint ?? null;

        // Only form and temp signups carry no source; OIDC and team
        // provisioning are never restricted by the policy.
        if (!input.source) {
            const refusal = await this.#policyRefusal(isTemp);
            if (refusal) return refusal;
        }

        if (
            bonusCode &&
            !(
                await checkSignupBonus(this.clients.event, bonusCode, {
                    ip: clientIp,
                    fingerprint,
                })
            ).valid
        ) {
            return { verdict: 'bonus_code_invalid' };
        }

        // Listeners can block (`allow = false`), require email/phone/card
        // verification, or refuse temp accounts (`no_temp_user`). They run
        // sequentially so multi-signal checks can short-circuit.
        const validateEvent = {
            req,
            ...(input.source ? { source: input.source } : {}),
            data: input.data,
            ip: clientIp,
            user_agent: req?.headers?.['user-agent'] ?? null,
            tls_fingerprint: req?.tlsFingerprint ?? null,
            email,
            // The form `email.validate` was given, so the abuse harness can
            // find the verdict that hook cached for this address.
            clean_email: cleanEmail(email),
            // Temp signups carry a synthetic address and skip email checks.
            is_temp: isTemp,
            allow: true,
            no_temp_user: false,
            requires_email_confirmation: false,
            requires_phone_verification: false,
            requires_card_verification: false,
            // Clear card and phone before email, and send the confirmation
            // email only then. Meaningless without a phone or card gate.
            email_gate_last: false,
            message: null as string | null,
            code: null as string | null,
            email_stream: null as string | null,
            ...(input.fingerprint !== undefined ? { fingerprint } : {}),
            // Signup-time reputation, persisted on the user row.
            reputation: null as number | null,
            // Keys the abuse decision trail; shown to a blocked user as the
            // Request Code.
            trail_id: undefined as string | undefined,
        };
        const validateMeta: EventMetadata = {};
        try {
            await this.clients.event?.emitAndWait(
                'puter.signup.validate',
                validateEvent,
                validateMeta,
            );
        } catch (e) {
            console.warn('[signup] validate hook failed:', e);
            validateMeta.listener_failed = true;
        }
        // A check that could not run is not a check that passed.
        if (validateMeta.listener_failed || !validateEvent.allow) {
            return {
                verdict: 'blocked',
                message: validateEvent.message,
                code: validateEvent.code,
                requestCode: validateEvent.trail_id,
            };
        }
        if (isTemp && validateEvent.no_temp_user) {
            return {
                verdict: 'no_temp_user',
                message: validateEvent.message,
                code: validateEvent.code,
            };
        }

        // The config switches force a gate on every signup (test/QA).
        let requiresPhoneVerification =
            Boolean(validateEvent.requires_phone_verification) ||
            Boolean(this.config.always_require_phone_verification);
        let requiresCardVerification =
            Boolean(validateEvent.requires_card_verification) ||
            Boolean(this.config.always_require_card_verification);

        if (bonusCode) {
            const verdict = await validateSignupBonus(
                this.clients.event,
                bonusCode,
                {
                    ...(input.source ? { source: input.source } : {}),
                    email,
                    clean_email: cleanEmail(email),
                    ip: clientIp,
                    ...(input.fingerprint !== undefined ? { fingerprint } : {}),
                    reputation: validateEvent.reputation,
                    requires_phone_verification: requiresPhoneVerification,
                    requires_card_verification: requiresCardVerification,
                },
            );
            if (!verdict.accepted) {
                return { verdict: 'bonus_code_invalid' };
            }
            requiresPhoneVerification = verdict.requiresPhoneVerification;
            requiresCardVerification = verdict.requiresCardVerification;
        }

        return {
            verdict: 'allowed',
            reputation: validateEvent.reputation,
            requiresEmailConfirmation: Boolean(
                validateEvent.requires_email_confirmation,
            ),
            requiresPhoneVerification,
            requiresCardVerification,
            emailGateLast:
                Boolean(validateEvent.email_gate_last) &&
                (requiresPhoneVerification || requiresCardVerification),
            emailStream: emailStreamName(validateEvent.email_stream),
        };
    }

    /** `runSignupGate`, throwing the 4xx a refused signup answers with. */
    async #passSignupGate(input: SignupGateInput): Promise<SignupAllowed> {
        const gate = await this.runSignupGate(input);
        if (gate.verdict === 'bonus_code_invalid') {
            throw bonusCodeInvalidError();
        }
        if (gate.verdict !== 'allowed') throw signupRefusedError(gate);
        return gate;
    }

    /**
     * The signup gate for a temp account about to become permanent. Throws the
     * 4xx a refused signup answers with; otherwise returns what to store with
     * the promotion. What the account already owes or has verified stands: the
     * gate only adds requirements, and only lowers its reputation.
     */
    async checkSaveAccount(
        user: UserRow,
        input: Pick<SignupGateInput, 'req' | 'data' | 'email' | 'fingerprint'>,
    ): Promise<{
        columns: Partial<UserRow>;
        metadata: Record<string, unknown>;
    }> {
        const gate = await this.#passSignupGate({
            ...input,
            isTemp: false,
            bonusCode: null,
        });
        const needsPhone =
            gate.requiresPhoneVerification && !hasVerifiedPhone(user);
        const needsCard =
            gate.requiresCardVerification && !hasVerifiedCard(user);
        const emailGateLast =
            gate.emailGateLast &&
            Boolean(
                needsPhone ||
                needsCard ||
                user.requires_phone_verification ||
                user.requires_card_verification,
            );
        return {
            columns: {
                ...(needsPhone ? { requires_phone_verification: true } : {}),
                ...(needsCard ? { requires_card_verification: true } : {}),
                ...(gate.reputation != null &&
                gate.reputation < (user.reputation ?? 100)
                    ? { reputation: gate.reputation }
                    : {}),
            },
            metadata: {
                // Cleared too: a save that failed may have left it set.
                ...(emailGateLast !== isEmailGateLast(user)
                    ? { emailGateLast }
                    : {}),
                ...(gate.emailStream ? { emailStream: gate.emailStream } : {}),
            },
        };
    }

    /**
     * A form or temp signup. Returns the account to sign in; throws the 4xx a
     * refused signup answers with.
     */
    async signup(input: SignupInput): Promise<SignupResult> {
        const { req, body, isTemp, fingerprint, bonusCode } = input;

        // Runs before the duplicate checks so a disabled endpoint doesn't
        // reveal which usernames or emails exist. Claiming a pre-existing
        // placeholder row is still allowed.
        if (this.config.disable_user_signup) {
            let claimable = false;
            if (!isTemp) {
                const existing = await this.stores.user.findEmailOwner(
                    body.email,
                );
                claimable =
                    existing !== null &&
                    (await this.holderAnswer(existing)) === 'claimable';
            }
            if (!claimable) {
                throw new HttpError(403, 'User registration is disabled.', {
                    legacyCode: 'signup_disabled',
                });
            }
        }

        // Independent reads, issued together; their errors keep this order.
        // The early email check spares an obvious duplicate the validate hook
        // and a bcrypt round. It runs again against the primary right before
        // the write, and the unique index catches whatever still slips through.
        const [usernameOwner, homePathConflict, emailClaim] =
            await Promise.allSettled([
                this.stores.user.getByUsername(body.username),
                this.stores.fsEntry.findHomePathConflict(
                    body.username,
                    undefined,
                    { includeDescendants: true },
                ),
                isTemp ? null : this.#resolveSignupEmailClaim(body.email),
            ]);
        const settled = <T>(result: PromiseSettledResult<T>): T => {
            if (result.status === 'rejected') throw result.reason;
            return result.value;
        };
        if (settled(usernameOwner)) {
            throw new HttpError(
                400,
                'This username already exists in our database. Please use another one.',
                { legacyCode: 'bad_request' },
            );
        }
        // A free username whose home path is occupied would provision a
        // second root there.
        if (settled(homePathConflict)) {
            throw new HttpError(400, 'This username is not available.', {
                legacyCode: 'bad_request',
            });
        }
        let pseudoUser = settled(emailClaim);

        // After our own reads: listeners may pay for outside lookups.
        if (!isTemp) await this.validateEmail(body.email, { source: 'signup' });

        const clientIp = requestIp(req);
        const proxyIpChain = req.headers['x-forwarded-for'];

        const gate = await this.#passSignupGate({
            req,
            data: body,
            email: body.email,
            isTemp,
            fingerprint,
            bonusCode,
        });

        const userUuid = uuidv4();
        const emailConfirmCode = generateEmailConfirmCode();
        const emailConfirmToken = uuidv4();
        const passwordHash = isTemp ? null : await hashPassword(body.password);
        const signupSqlTs = new Date()
            .toISOString()
            .slice(0, 19)
            .replace('T', ' ');

        // The validate hook and bcrypt take long enough for a concurrent
        // signup to take the address or claim the same placeholder row.
        let releaseIds: number[] = [];
        if (!isTemp) {
            ({ placeholder: pseudoUser, releaseIds } =
                await this.#lastSignupEmailCheck(body.email));
        }
        const release = { email: body.email as string, ids: releaseIds };

        let user: UserRow;
        if (pseudoUser) {
            // Guarded: two signups that both read this row as claimable would
            // otherwise both "succeed", the second overwriting the first.
            let claimed: boolean;
            try {
                claimed = await this.stores.user.claimPlaceholder(
                    pseudoUser.id,
                    release.email,
                    {
                        username: body.username,
                        password: passwordHash,
                        uuid: userUuid,
                        email_confirm_code: emailConfirmCode,
                        email_confirm_token: emailConfirmToken,
                        email_confirmed: 0,
                        requires_email_confirmation: 1,
                        last_activity_ts: signupSqlTs,
                        ...(gate.reputation != null
                            ? { reputation: gate.reputation }
                            : {}),
                        requires_phone_verification:
                            gate.requiresPhoneVerification ? 1 : 0,
                        requires_card_verification:
                            gate.requiresCardVerification ? 1 : 0,
                    },
                    release.ids,
                );
            } catch (e) {
                // Another account took the address since the check above.
                if (isOwnedEmailConflict(e)) throw emailTaken();
                if (
                    await isUsernameTaken(
                        this.stores.user,
                        e,
                        body.username,
                        pseudoUser.id,
                    )
                ) {
                    throw new HttpError(
                        400,
                        'This username already exists in our database. Please use another one.',
                        { legacyCode: 'bad_request' },
                    );
                }
                throw e;
            }
            if (!claimed) {
                throw new HttpError(
                    400,
                    'This email already exists in our database. Please use another one.',
                    { legacyCode: 'bad_request' },
                );
            }
            await promoteToVerifiedGroup(this.stores.group, this.config, {
                ...pseudoUser,
                username: body.username,
            });
            user = (await this.stores.user.getById(pseudoUser.id, {
                force: true,
            }))!;
            // Skipped when an earlier signup already gave the row its folders.
            try {
                await generateDefaultFsentries(
                    this.clients.db,
                    this.stores.user,
                    user,
                );
            } catch (e) {
                console.warn('[signup] generateDefaultFsentries failed:', e);
            }
        } else {
            try {
                user = await provisionUser(
                    {
                        db: this.clients.db,
                        userStore: this.stores.user,
                        groupStore: this.stores.group,
                    },
                    {
                        username: body.username,
                        uuid: userUuid,
                        password: passwordHash,
                        email: isTemp ? null : body.email,
                        clean_email: isTemp ? null : cleanEmail(body.email),
                        free_storage: this.config.storage_capacity ?? null,
                        requires_email_confirmation:
                            !isTemp || gate.requiresEmailConfirmation,
                        email_confirm_code: emailConfirmCode,
                        email_confirm_token: emailConfirmToken,
                        audit_metadata: {
                            ip: clientIp,
                            ip_fwd: proxyIpChain,
                            user_agent: req.headers?.['user-agent'],
                            origin: req.headers?.origin,
                            fingerprint,
                        },
                        signup_ip: clientIp,
                        // The abuse harness and the admin IP lookup key on this
                        // column; the raw chain stays in `audit_metadata`.
                        signup_ip_forwarded: clientIp,
                        signup_user_agent: req.headers?.['user-agent'] ?? null,
                        signup_tls_fingerprint: req.tlsFingerprint ?? null,
                        signup_origin:
                            (req.headers?.origin as string | null) ?? null,
                        signup_server: this.config.serverId,
                        referrer: (body.referrer as string | null) ?? null,
                        last_activity_ts: signupSqlTs,
                        reputation: gate.reputation,
                        // Collected later in the verification dialog.
                        phone: null,
                        requires_phone_verification:
                            gate.requiresPhoneVerification,
                        requires_card_verification:
                            gate.requiresCardVerification,
                    },
                    isTemp
                        ? this.config.default_temp_group
                        : this.config.default_user_group,
                    { release },
                );
            } catch (e) {
                // Lost the race between the re-check above and the insert.
                if (isOwnedEmailConflict(e)) {
                    throw new HttpError(
                        400,
                        'This email already exists in our database. Please use another one.',
                        { legacyCode: 'bad_request' },
                    );
                }
                if (await isUsernameTaken(this.stores.user, e, body.username)) {
                    throw new HttpError(
                        400,
                        'This username already exists in our database. Please use another one.',
                        { legacyCode: 'bad_request' },
                    );
                }
                throw e;
            }
        }

        const emailGateLast = !isTemp && gate.emailGateLast;
        // A claimed row may hold the stream of an earlier signup.
        const storedStream = user.metadata?.emailStream ?? null;
        const metadataPatch = {
            ...(emailGateLast ? { emailGateLast: true } : {}),
            ...(gate.emailStream !== storedStream
                ? { emailStream: gate.emailStream }
                : {}),
        };
        if (Object.keys(metadataPatch).length > 0) {
            await this.stores.user.updateMetadata(user.id, metadataPatch);
            user = {
                ...user,
                metadata: { ...user.metadata, ...metadataPatch },
            };
        }

        let confirmationEmailSent: boolean | undefined;
        if (!isTemp && user.requires_email_confirmation && !emailGateLast) {
            confirmationEmailSent = await this.sendConfirmationEmail(
                user,
                'signup',
                (body.send_confirmation_code ?? true)
                    ? { code: emailConfirmCode }
                    : { token: emailConfirmToken },
            );
        }

        this.announceSignup(user, {
            ip: clientIp,
            bonusCode,
            fingerprint,
            // The created/claimed row: a claimed placeholder has credentials.
            isTemp: isTemporaryAccount(user),
            saveAccount: !isTemp,
        });
        return {
            user,
            ...(confirmationEmailSent !== undefined
                ? { confirmationEmailSent }
                : {}),
        };
    }

    /**
     * Signup events, keyed the same for every signup route so welcome mail,
     * mailing-list sync and the abuse counters treat them alike. Best-effort.
     */
    announceSignup(
        user: UserRow,
        opts: {
            ip: string | null;
            bonusCode: string | null;
            /** Omitted by sources that never collect one. */
            fingerprint?: string | null;
            isTemp?: boolean;
            /** Omitted for form and temp signups. */
            source?: 'oidc';
            /** The provider verified the address, so this is its confirmation. */
            emailConfirmed?: boolean;
            saveAccount: boolean;
        },
    ): void {
        if (opts.emailConfirmed) this.#emitEmailConfirmed(user);
        try {
            this.clients.event?.emit(
                'puter.signup.success',
                {
                    user_id: user.id,
                    user_uuid: user.uuid,
                    email: user.email as string,
                    username: user.username,
                    ...(opts.fingerprint !== undefined
                        ? { fingerprint: opts.fingerprint }
                        : {}),
                    ...(opts.isTemp !== undefined
                        ? { is_temp: opts.isTemp }
                        : {}),
                    ...(opts.source ? { source: opts.source } : {}),
                    // Must match the validate event's address, or per-IP
                    // counters are written under one key and read under another.
                    ip: opts.ip,
                    ...(opts.bonusCode ? { bonus_code: opts.bonusCode } : {}),
                },
                {},
            );
        } catch {
            // ignore — event emission shouldn't block signup
        }
        if (!opts.saveAccount) return;
        try {
            this.clients.event?.emit(
                'user.save_account',
                { user_id: user.id },
                {},
            );
        } catch {
            // ignore
        }
    }

    /** The stream this account's confirmation emails are sent on. */
    confirmationStream(user: UserRow): string {
        const stored = user.metadata?.emailStream;
        return typeof stored === 'string' ? stored : 'signup';
    }

    /**
     * Send an email-gate-last account its confirmation email once card and
     * phone are cleared. Once per account; `/send-confirm-email` resends.
     */
    async sendDeferredConfirmationEmail(userId: number): Promise<void> {
        const user = await this.stores.user.getById(userId, { force: true });
        if (!user || !isEmailGateLast(user)) return;
        if (user.metadata?.emailGateLastSent === true) return;
        if (user.email_confirmed || !user.requires_email_confirmation) return;
        if (user.requires_phone_verification || user.requires_card_verification)
            return;
        await this.stores.user.updateMetadata(user.id, {
            emailGateLastSent: true,
        });
        let code =
            typeof user.email_confirm_code === 'string'
                ? user.email_confirm_code
                : null;
        if (!code) {
            code = generateEmailConfirmCode();
            const stored = await this.stores.user.setConfirmCodeIfCurrent(
                user.id,
                user.email as string,
                { email_confirm_code: code },
            );
            if (!stored) return;
        }
        await this.sendConfirmationEmail(user, 'deferred', { code });
    }

    /**
     * Send the confirmation code (or link) for the account's address. A lost
     * message is alarmed rather than thrown: the account exists either way.
     * Resolves to whether the transport accepted the message.
     */
    async sendConfirmationEmail(
        user: UserRow,
        stage: ConfirmationEmailStage,
        message: { code: string } | { token: string },
    ): Promise<boolean> {
        if (!this.clients.email || !user.email) return false;
        const stream = this.confirmationStream(user);
        if ('code' in message) await this.#markConfirmationCodeSent(user.id);
        try {
            const sent =
                'code' in message
                    ? await this.clients.email.send(
                          user.email,
                          'email_verification_code',
                          { code: message.code },
                          { stream },
                      )
                    : await this.clients.email.send(
                          user.email,
                          'email_verification_link',
                          {
                              link: `${this.config.origin}/confirm-email-by-token?token=${message.token}&user_uuid=${user.uuid}`,
                          },
                          { stream },
                      );
            // `null` = dropped for want of a transport; silent otherwise.
            if (sent === null) {
                this.#confirmationEmailFailed(stage, user, null);
                return false;
            }
            return true;
        } catch (e) {
            this.#confirmationEmailFailed(stage, user, e);
            return false;
        }
    }

    /**
     * Whether the account's confirmation code was mailed within the hour. Fails
     * open: when the marker can't be read, the code is honored.
     */
    async isConfirmationCodeCurrent(userId: number): Promise<boolean> {
        try {
            const { res } = await this.stores.kv.get({
                key: confirmationCodeSentKey(userId),
            });
            return res != null;
        } catch (e) {
            console.warn('[confirm-email] code marker read failed:', e);
            return true;
        }
    }

    // Best effort: without the marker the code reads as expired, and a resend
    // writes it again.
    async #markConfirmationCodeSent(userId: number): Promise<void> {
        try {
            await this.stores.kv.set({
                key: confirmationCodeSentKey(userId),
                value: true,
                expireAt:
                    Math.floor(Date.now() / 1000) +
                    CONFIRMATION_CODE_TTL_SECONDS,
            });
        } catch (e) {
            console.warn('[confirm-email] code marker write failed:', e);
        }
    }

    /**
     * Confirm the account's current address, for the code and the link routes
     * alike. Re-runs the email checks (the address may have been blocked since
     * signup), refuses an address another account holds (`holderAnswer`), and
     * takes it off every other row. Another account's pending change to this
     * address needs no cleanup: `/change_email/confirm` refuses an address a
     * confirmed account owns. `dropPassword`, for an address proven some other
     * way, removes the password in the same write. Refused with 409 when the
     * address changed meanwhile.
     */
    async confirmEmail(
        user: UserRow,
        {
            originalClientSocketId,
            dropPassword = false,
        }: { originalClientSocketId?: unknown; dropPassword?: boolean } = {},
    ): Promise<void> {
        const email = user.email as string;
        await this.validateEmail(email, { source: 'confirm_email', user });

        const { held, release, claimable } = await this.emailHolders(
            email,
            user.id,
        );
        if (held.some((rival) => rival.email_confirmed)) {
            throw new HttpError(
                400,
                'This email was confirmed on a different account.',
                { legacyCode: 'email_already_in_use' as never },
            );
        }
        if (held.length > 0) {
            throw new HttpError(400, 'This email is already in use.', {
                legacyCode: 'email_already_in_use' as never,
            });
        }

        // Only one row may own an address once this one is confirmed, so the
        // others lose it in the same write.
        let confirmed: boolean;
        try {
            confirmed = await this.stores.user.confirmEmailIfCurrent(
                user.id,
                email,
                {
                    dropPassword,
                    releaseIds: [...release, ...claimable].map(({ id }) => id),
                },
            );
        } catch (e) {
            // An owner the checks above don't strip, such as a variant
            // spelling the index's collation folds together.
            if (!isOwnedEmailConflict(e)) throw e;
            throw new HttpError(400, 'This email is already in use.', {
                legacyCode: 'email_already_in_use' as never,
            });
        }
        if (!confirmed) {
            throw new HttpError(409, 'The email address changed. Try again.', {
                legacyCode: 'conflict',
            });
        }
        await this.announceEmailConfirmed(user, { originalClientSocketId });
    }

    /**
     * What follows an account's first confirmed address, whichever route
     * confirmed it: the verified group, other tabs, and listeners.
     */
    async announceEmailConfirmed(
        user: UserRow,
        { originalClientSocketId }: { originalClientSocketId?: unknown } = {},
    ): Promise<void> {
        await promoteToVerifiedGroup(this.stores.group, this.config, user);

        // Best-effort side channels. Other tabs refresh; the one that sent
        // the code (named by its socket id) already knows.
        try {
            await this.services.socket.send(
                { room: user.id },
                'user.email_confirmed',
                originalClientSocketId === undefined
                    ? {}
                    : { original_client_socket_id: originalClientSocketId },
            );
        } catch {
            // ignore
        }
        this.#emitEmailConfirmed(user);
    }

    /**
     * What another account that wants `holder`'s address may do: leave it
     * (`held`), clear it off `holder` and take it (`release`), or convert the
     * password-less placeholder row (`claimable`). A confirmed address is held;
     * `email.holder` listeners answer for an unconfirmed one, and without an
     * answer a password holds it.
     */
    async holderAnswer(holder: EmailHolder): Promise<EmailHolderAnswer> {
        if (holder.email_confirmed) return 'held';
        const answer = await this.askHolder(holder);
        if (answer) return answer;
        return holder.password !== null ? 'held' : 'claimable';
    }

    /**
     * The `email.holder` listeners' answer about an unconfirmed holder, or
     * null. Throws a retryable 503 when a listener failed: nobody may take the
     * address on a guess.
     */
    async askHolder(
        holder: EmailHolder,
    ): Promise<Exclude<EmailHolderAnswer, 'claimable'> | null> {
        const event: EventMap['email.holder'] = {
            email: holder.email ?? '',
            userId: holder.id,
            answer: null,
        };
        const meta: EventMetadata = {};
        try {
            await this.clients.event?.emitAndWait('email.holder', event, meta);
        } catch (e) {
            meta.listener_failed = true;
            console.error('[email-holder] hook failed:', e);
        }
        if (meta.listener_failed) {
            throw new HttpError(
                503,
                'The email address could not be checked. Please try again.',
                { legacyCode: 'service_unavailable' },
            );
        }
        return event.answer === 'held' || event.answer === 'release'
            ? event.answer
            : null;
    }

    /** Every account but `exceptUserId` holding `email`, by `holderAnswer`. */
    async emailHolders(
        email: string,
        exceptUserId: number | null = null,
    ): Promise<Record<EmailHolderAnswer, UserRow[]>> {
        const rows = await this.stores.user.listEmailHolders(
            email,
            exceptUserId,
        );
        const answers = await Promise.all(
            rows.map((row) => this.holderAnswer(row)),
        );
        const sorted: Record<EmailHolderAnswer, UserRow[]> = {
            held: [],
            release: [],
            claimable: [],
        };
        rows.forEach((row, i) => sorted[answers[i]].push(row));
        return sorted;
    }

    /**
     * Decide whether a signup may take `email`, and hand back the placeholder
     * row it should convert instead of inserting a new one. Throws when a live
     * account owns the address.
     */
    async #resolveSignupEmailClaim(email: string): Promise<UserRow | null> {
        const existing = await this.stores.user.findEmailOwner(email);
        if (!existing) return null;
        const answer = await this.holderAnswer(existing);
        if (answer === 'held') throw emailTaken();
        return answer === 'claimable' ? existing : null;
    }

    /**
     * The check right before the write, from the primary: the placeholder to
     * convert, and the holders the write takes the address off.
     */
    async #lastSignupEmailCheck(
        email: string,
    ): Promise<{ placeholder: UserRow | null; releaseIds: number[] }> {
        const { held, release, claimable } = await this.emailHolders(email);
        if (held.length > 0) throw emailTaken();
        return {
            placeholder: claimable[0] ?? null,
            releaseIds: release.map(({ id }) => id),
        };
    }

    #emitEmailConfirmed(user: UserRow): void {
        try {
            this.clients.event?.emit(
                'user.email-confirmed',
                {
                    user_id: user.id,
                    user_uid: user.uuid,
                    email: user.email as string,
                },
                {},
            );
        } catch {
            // ignore — a side-channel signal, not load-bearing
        }
    }

    /**
     * Alarm on a confirmation email that did not reach the recipient: a
     * `requires_email_confirmation` account can't be used until it does. `cause
     * === null` is the silent no-transport drop. `sole_gate` reports that no
     * phone/card gate is outstanding either.
     */
    #confirmationEmailFailed(
        stage: ConfirmationEmailStage,
        user: UserRow,
        cause: unknown,
    ): void {
        const email = user.email ?? null;
        const detail =
            cause instanceof Error
                ? cause.message
                : cause === null
                  ? 'no transport configured (message dropped)'
                  : String(cause);
        const route =
            stage === 'resend'
                ? 'send-confirm-email'
                : stage === 'save-account' ||
                    stage === 'sign-in' ||
                    stage === 'team'
                  ? stage
                  : 'signup';
        console.warn(`[${route}] confirmation email not delivered: ${detail}`);
        // Best-effort: failing to alarm must not fail the signup.
        try {
            this.clients.alarm?.create(
                `auth:confirmation-email-send-failed:${stage}`,
                'Confirmation email could not be sent — gated accounts cannot be used until it arrives',
                {
                    stage,
                    user_uid: user.uuid ?? null,
                    username: user.username ?? null,
                    email,
                    email_domain: email?.split('@')[1] ?? null,
                    sole_gate:
                        !user.requires_phone_verification &&
                        !user.requires_card_verification,
                    detail,
                    ...(cause instanceof Error ? { error: cause } : {}),
                },
                'info',
                { channel: 'email' },
            );
        } catch (e) {
            console.warn(`[${stage}] confirmation-email alarm failed:`, e);
        }
    }
}
