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

import { TOTP } from 'otpauth';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import defaultConfig from '../../../../config.default.json' with { type: 'json' };
import { makeActor } from '../../core/actor.js';
import { antiCsrf } from '../../core/http/middleware/antiCsrf.js';
import {
    caseRandom,
    Findings,
    fuzzCases,
    mutate,
    pick,
    type Random,
} from '../../drivers/ai/shared/fuzzTestUtil.js';
import { hashRecoveryCode } from '../../services/auth/OTPUtil.js';
import type { UserRow } from '../../stores/user/UserStore.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import { credentialFingerprint, hashPassword } from '../../util/credentials.js';

const SEED = Number(process.env.PUTER_FUZZ_SEED) || 1;
const PASSWORD = 'fuzz-account-password';
const OTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DP';
const RECOVERY_CODES = ['RECOVER1', 'RECOVER2'];
const CONFIRM_CODE = '123456';
const COOKIE_NAME = defaultConfig.cookie_name;
const CASE_TIMEOUT_MS = 15_000;

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

type Account = 'plain' | 'twoFactor' | 'unconfirmed' | 'temp';
type Stage = {
    user: UserRow;
    suffix: string;
    sessionUid: string;
    accessToken: string;
};

interface Route {
    method?: string;
    path: string;
    /** Query string or path parameters, filled in per case. */
    target?: (stage: Stage) => string;
    host: 'root' | 'api';
    /** Whose session the request carries, and the account state it starts in. */
    account: Account;
    signedIn: boolean;
    body: (stage: Stage) => Json;
    antiCsrf?: boolean;
}

describe('auth routes against malformed input', () => {
    let env: PuterTestEnv;
    let hash: string;
    let appUid: string;
    let ownerId: number;
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);

    const otp = () =>
        new TOTP({
            issuer: 'puter.com',
            algorithm: 'SHA1',
            digits: 6,
            secret: OTP_SECRET,
        }).generate();

    const accountRow = (kind: Account, suffix: string): Json => ({
        uuid: uuidv4(),
        username: `fz_${suffix}`,
        password: kind === 'temp' ? null : hash,
        email: kind === 'temp' ? null : `fz_${suffix}@test.local`,
        clean_email: kind === 'temp' ? null : `fz_${suffix}@test.local`,
        email_confirmed: kind === 'unconfirmed' || kind === 'temp' ? 0 : 1,
        requires_email_confirmation: kind === 'unconfirmed' ? 1 : 0,
        email_confirm_code: kind === 'unconfirmed' ? CONFIRM_CODE : null,
        otp_enabled: kind === 'twoFactor',
        otp_secret: kind === 'temp' ? null : OTP_SECRET,
        otp_recovery_codes: RECOVERY_CODES.map(hashRecoveryCode).join(','),
        pass_recovery_token: 'recovery-token',
        change_email_confirm_token: 'change-token',
        unconfirmed_change_email: `fz_next_${suffix}@test.local`,
        suspended: 0,
    });

    const signOtp = (claims: Json) =>
        env.server.services.token.sign('otp', claims, { expiresIn: '1h' });

    const secondFactorToken = (user: UserRow) =>
        signOtp({
            user_uid: user.uuid,
            purpose: 'otp-login',
            origin: 'password',
            jti: uuidv4(),
            pwf: credentialFingerprint(hash),
        });

    const recoveryToken = (user: UserRow) =>
        signOtp({
            token: 'recovery-token',
            user_uid: user.uuid,
            email: user.email,
            purpose: 'pass-recovery',
        });

    const root = (
        path: Route['path'],
        account: Account,
        signedIn: boolean,
        body: Route['body'],
        extra: Partial<Route> = {},
    ): Route => ({
        method: 'POST',
        path,
        host: 'root',
        account,
        signedIn,
        body,
        ...extra,
    });
    const api = (...args: Parameters<typeof root>): Route => ({
        ...root(...args),
        host: 'api',
    });

    const routes: Route[] = [
        root('/login', 'plain', false, ({ user }) => ({
            username: user.username,
            password: PASSWORD,
        })),
        root('/login', 'twoFactor', false, ({ user }) => ({
            email: user.email,
            password: PASSWORD,
        })),
        root('/login/otp', 'twoFactor', false, ({ user }) => ({
            token: secondFactorToken(user),
            code: otp(),
        })),
        root('/login/recovery-code', 'twoFactor', false, ({ user }) => ({
            token: secondFactorToken(user),
            code: RECOVERY_CODES[0],
        })),
        api('/login/set', 'plain', false, () => ({
            session: uuidv4(),
            auth_token: 'token',
        })),
        root('/auth/sign-in-options', 'plain', false, ({ user }) => ({
            email: user.email,
        })),
        root('/auth/oidc/verify-popup-return', 'plain', false, () => ({
            opener_state: 'state',
        })),
        root('/signup', 'plain', false, ({ suffix }) => ({
            username: `new_${suffix}`,
            email: `new_${suffix}@test.local`,
            password: PASSWORD,
            fingerprint: 'print',
            referrer: 'https://example.com',
        })),
        root('/signup', 'plain', false, () => ({ is_temp: true })),
        root('/signup', 'plain', false, ({ suffix }) => ({
            is_temp: true,
            username: `tmp_${suffix}`,
            email: `tmp_${suffix}@test.local`,
            password: PASSWORD,
        })),
        root('/signup/bonus-code/check', 'plain', false, () => ({
            bonusCode: 'CODE',
            fingerprint: 'print',
        })),
        root('/send-confirm-email', 'unconfirmed', true, () => ({})),
        root('/confirm-email', 'unconfirmed', true, () => ({
            code: CONFIRM_CODE,
            original_client_socket_id: 'socket',
        })),
        root('/send-confirm-phone', 'plain', true, () => ({
            phone: '+16045550100',
        })),
        root('/confirm-phone', 'plain', true, () => ({
            code: '123456',
            original_client_socket_id: 'socket',
        })),
        root('/card-verification/setup', 'plain', true, () => ({})),
        root('/card-verification/confirm', 'plain', true, () => ({
            setup_intent_id: 'seti_1',
        })),
        root('/send-pass-recovery-email', 'plain', false, ({ user }) => ({
            email: user.email,
        })),
        root('/send-pass-recovery-email', 'plain', false, ({ user }) => ({
            username: user.username,
        })),
        root('/verify-pass-recovery-token', 'plain', false, ({ user }) => ({
            token: recoveryToken(user),
        })),
        root('/set-pass-using-token', 'plain', false, ({ user }) => ({
            token: recoveryToken(user),
            password: 'another-password',
        })),
        root('/user-protected/change-password', 'plain', true, () => ({
            password: PASSWORD,
            new_pass: 'another-password',
        })),
        root(
            '/user-protected/change-username',
            'plain',
            true,
            ({ suffix }) => ({
                password: PASSWORD,
                new_username: `ren_${suffix}`,
            }),
        ),
        root('/user-protected/change-email', 'plain', true, ({ suffix }) => ({
            password: PASSWORD,
            new_email: `chg_${suffix}@test.local`,
        })),
        root('/user-protected/change-email', 'twoFactor', true, () => ({
            password: PASSWORD,
            new_email: 'chg@test.local',
            code: otp(),
        })),
        root('/user-protected/setup-2fa', 'plain', true, () => ({
            password: PASSWORD,
        })),
        root('/user-protected/disable-2fa', 'twoFactor', true, () => ({
            password: PASSWORD,
            code: otp(),
        })),
        api('/auth/configure-2fa/test', 'plain', true, () => ({
            code: otp(),
        })),
        api('/auth/configure-2fa/test', 'temp', true, () => ({
            code: '123456',
        })),
        api('/auth/configure-2fa/enable', 'plain', true, () => ({
            code: otp(),
        })),
        root('/change_email/confirm', 'plain', false, () => ({}), {
            target: ({ user }) =>
                `/change_email/confirm?token=${encodeURIComponent(
                    signOtp({
                        token: 'change-token',
                        user_id: user.id,
                        purpose: 'change-email',
                    }),
                )}`,
        }),
        root('/save_account', 'temp', true, ({ suffix }) => ({
            username: `sav_${suffix}`,
            email: `sav_${suffix}@test.local`,
            password: PASSWORD,
        })),
        api('/auth/elevate', 'plain', true, () => ({ password: PASSWORD })),
        api('/auth/elevate', 'twoFactor', true, () => ({ code: otp() })),
        api('/auth/first-party-session', 'plain', true, () => ({
            origin: env.origin,
        })),
        api('/auth/email-notifications', 'plain', true, () => ({
            enabled: true,
        })),
        api(
            '/auth/revoke-session',
            'plain',
            true,
            ({ sessionUid }) => ({ uuid: sessionUid }),
            { antiCsrf: true },
        ),
        api(
            '/auth/revoke-all-sessions',
            'plain',
            true,
            () => ({ include_current: false, include_apps: false }),
            { antiCsrf: true },
        ),
        api(
            '/auth/sessions/:uuid/label',
            'plain',
            true,
            () => ({ label: 'a' }),
            {
                method: 'PATCH',
                target: ({ sessionUid }) =>
                    `/auth/sessions/${sessionUid}/label`,
                antiCsrf: true,
            },
        ),
        api('/auth/create-access-token', 'plain', true, ({ user }) => ({
            permissions: [[`fs:/${user.username}/Documents:read`]],
            expiresIn: '1h',
            label: 'token',
        })),
        api(
            '/auth/revoke-access-token',
            'plain',
            true,
            ({ accessToken }) => ({ tokenOrUuid: accessToken }),
            { antiCsrf: true },
        ),
        api(
            '/auth/revoke-own-access-token',
            'plain',
            true,
            ({ accessToken }) => ({ token: accessToken }),
        ),
        api('/auth/check-permissions', 'plain', true, ({ user }) => ({
            permissions: [`fs:/${user.username}/Documents:read`, 'driver:x'],
            app_uid: appUid,
        })),
        api('/auth/grant-user-app', 'plain', true, ({ user }) => ({
            app_uid: appUid,
            permissions: [`fs:/${user.username}/Documents:read`],
            extra: {},
            meta: {},
        })),
        api('/auth/revoke-user-app', 'plain', true, ({ user }) => ({
            app_uid: appUid,
            permission: `fs:/${user.username}/Documents:read`,
            meta: {},
        })),
        api('/auth/revoke-user-user', 'plain', true, ({ user }) => ({
            target_username: 'otheruser',
            permission: `fs:/${user.username}/Documents:read`,
            meta: {},
        })),
        api('/auth/grant-dev-app', 'plain', true, ({ user }) => ({
            app_uid: appUid,
            permission: `fs:/${user.username}/Documents:read`,
            extra: {},
            meta: {},
        })),
        api('/auth/revoke-dev-app', 'plain', true, ({ user }) => ({
            app_uid: appUid,
            permission: `fs:/${user.username}/Documents:read`,
            meta: {},
        })),
        api('/auth/app-uid-from-origin', 'plain', true, () => ({
            origin: 'https://example.com',
        })),
        api('/auth/get-user-app-token', 'plain', true, () => ({
            origin: 'https://example.com',
        })),
        api('/auth/get-user-app-token', 'plain', true, () => ({
            app_uid: appUid,
        })),
        api('/auth/check-app', 'plain', true, () => ({
            origin: 'https://example.com',
        })),
    ];

    beforeAll(async () => {
        env = await setupPuterTestEnv();
        hash = await hashPassword(PASSWORD);
        const { stores } = env.server;
        ownerId = (await stores.user.getByUsername(env.users.admin.username))!
            .id;
        const app = await stores.app.create(
            {
                name: 'auth-fuzz-app',
                title: 'Auth fuzz app',
                index_url: 'https://fuzz-app.example/',
            } as never,
            { ownerUserId: ownerId } as never,
        );
        appUid = (app as unknown as { uid: string }).uid;
        process.on('unhandledRejection', onRejection);
    }, 120_000);

    afterAll(async () => {
        process.off('unhandledRejection', onRejection);
        vi.restoreAllMocks();
        await env?.shutdown();
    });

    const victim = async () => {
        const [row] = await env.server.clients.db.read(
            'SELECT * FROM `user` WHERE `username` = ?',
            [env.users.other.username],
        );
        const { last_activity_ts: _activity, ...rest } = row as Json;
        return JSON.stringify(rest);
    };

    const runCase = async (route: Route, random: Random, index: number) => {
        const { server } = env;
        await server.clients.redis.flushall();
        const suffix = `${SEED}_${index}`;
        // `create` takes a fixed set of columns; the rest go in as an update.
        const row = accountRow(route.account, suffix);
        const created = await server.stores.user.create(row as never);
        await server.stores.user.update(created!.id, row);
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            created!,
        );
        await server.stores.kv.set({
            key: `email-confirm-code-sent:${created!.id}`,
            value: true,
        });
        const user = (await server.stores.user.getById(created!.id, {
            force: true,
        }))!;
        const actor = makeActor({ user });
        const accessToken = await server.services.auth.createAccessToken(
            actor,
            [[`fs:/${user.username}/Documents:read`]],
        );
        // A session besides the request's own, for the routes that name one.
        const other = await server.services.auth.createSessionToken(user, {});
        const stage = {
            user,
            suffix,
            sessionUid: other.session.uuid as string,
            accessToken,
        };
        const valid = route.body(stage);
        let body: unknown = valid;
        if (random() < 0.05)
            body = pick<unknown>(random, [null, [], 'text', 1, true, [valid]]);
        else if (random() > 0.05) body = mutate(valid, random);
        const headers: Record<string, string> = {
            'content-type': 'application/json',
            origin: env.origin,
        };
        if (route.antiCsrf && isRecord(body))
            body.anti_csrf = await antiCsrf.createToken(user.uuid);
        if (route.signedIn) {
            const { token } = await server.services.auth.createSessionToken(
                user,
                {},
            );
            if (route.host === 'root')
                headers.cookie = `${COOKIE_NAME}=${token}`;
            else headers.authorization = `Bearer ${token}`;
        }
        const path = route.target?.(stage) ?? route.path;
        const response = await fetch(
            new URL(path, route.host === 'root' ? env.origin : env.apiOrigin),
            {
                method: route.method,
                headers,
                body: JSON.stringify(body),
                redirect: 'manual',
                signal: AbortSignal.timeout(CASE_TIMEOUT_MS),
            },
        );
        return { response, text: await response.text(), body, user };
    };

    it('answers every request without failing or leaking', async () => {
        const errors: string[] = [];
        const note = (...args: unknown[]) => {
            const error = args.find((arg) => arg instanceof Error) as
                Error | undefined;
            errors.push(
                error?.stack?.split('\n').slice(0, 4).join(' | ') ??
                    args.map(String).join(' ').slice(0, 300),
            );
        };
        vi.spyOn(console, 'error').mockImplementation(note);
        vi.spyOn(console, 'warn').mockImplementation(note);

        const findings = new Findings();
        const statuses = new Map<string, Record<string, number>>();
        const before = await victim();
        const cases = fuzzCases(600);
        for (let index = 0; index < cases; index++) {
            const random = caseRandom(SEED, index);
            // Every route in turn, so each gets the same share.
            const route = routes[index % routes.length]!;
            const label = route.path;
            errors.length = 0;
            let result: Awaited<ReturnType<typeof runCase>>;
            try {
                result = await runCase(route, random, index);
            } catch (e) {
                findings.add(`${label} no response: ${e}`, index, label, null);
                continue;
            }
            const { response, text, body, user } = result;
            const seen = statuses.get(label) ?? {};
            seen[response.status] = (seen[response.status] ?? 0) + 1;
            statuses.set(label, seen);

            // 503 is phone verification without a provider configured.
            if (response.status >= 500 && response.status !== 503)
                findings.add(
                    `${label} ${response.status}: ${errors.at(-1) ?? text.slice(0, 200)}`,
                    index,
                    label,
                    body,
                );
            if (rejections.length)
                findings.add(
                    `${label} unhandled rejection: ${String((rejections.splice(0)[0] as Error)?.stack).slice(0, 300)}`,
                    index,
                    label,
                    body,
                );
            // Setup hands the new secret and codes to the account's owner.
            const secrets = [hash, OTP_SECRET, hashRecoveryCode('RECOVER2')];
            if (secrets.some((secret) => text.includes(secret)))
                findings.add(`${label} leaks a secret`, index, label, body);

            const after = (await env.server.stores.user.getById(user.id, {
                force: true,
            })) as UserRow | null;
            if (
                !after ||
                !/^\w{1,45}$/.test(after.username) ||
                (after.email !== null && !/^[^@\s]+@[^@\s]+$/.test(after.email))
            )
                findings.add(
                    `${label} stored a malformed account`,
                    index,
                    label,
                    { body, after },
                );
        }
        if ((await victim()) !== before)
            findings.add('another account changed', cases, '', null);
        findings.assertNone();
        expect(statuses.size).toBeGreaterThan(0);
    }, 3_600_000);
});
