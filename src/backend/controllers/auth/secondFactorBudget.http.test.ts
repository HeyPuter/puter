import bcrypt from 'bcrypt';
import { TOTP } from 'otpauth';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { instrumentClientIo } from '../../benchUtil.js';
import { checkRateLimit } from '../../core/http/middleware/rateLimit.js';
import { hashRecoveryCode } from '../../services/auth/OTPUtil.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
} from '../../testUtil.js';

// Every TOTP and recovery code check on an account with 2FA on reserves a slot
// in one per-account budget of 10 wrong codes per 30 minutes before the code is
// checked.
describe('the wrong-code budget for a second factor', () => {
    let env: PuterTestEnv;
    const password = 'second-factor-budget-password';
    const secret = 'JBSWY3DPEHPK3PXP';
    const totp = new TOTP({ secret, digits: 6, algorithm: 'SHA1' });

    beforeAll(async () => {
        env = await setupPuterTestEnv();
    }, 120_000);
    afterAll(async () => {
        await env?.shutdown();
    });
    // The routes' own per-IP limits would otherwise carry over between cases.
    beforeEach(async () => {
        await env.server.clients.redis.flushall();
    });

    const post = async (
        path: string,
        body: Record<string, unknown>,
        {
            userAgent = 'budget-agent',
            cookie,
            bearer,
        }: { userAgent?: string; cookie?: string; bearer?: string } = {},
    ) => {
        const response = await fetch(new URL(path, bearer ? env.apiOrigin : env.origin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'user-agent': userAgent,
                ...(cookie ? { cookie } : {}),
                ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
            },
            body: JSON.stringify(body),
        });
        const text = await response.text();
        let json: Record<string, unknown> | null = null;
        try {
            json = JSON.parse(text);
        } catch {
            json = null;
        }
        return { response, status: response.status, body: json };
    };

    const dav = async (username: string, secretPart: string, userAgent: string) => {
        const port = new URL(env.apiOrigin).port;
        const auth = Buffer.from(`${username}:${secretPart}`).toString('base64');
        const response = await fetch(`http://dav.puter.localhost:${port}/${username}/`, {
            method: 'PROPFIND',
            headers: {
                Authorization: `Basic ${auth}`,
                Depth: '0',
                'user-agent': userAgent,
            },
        });
        await response.arrayBuffer();
        return response.status;
    };

    const wrongCodes = (count: number) => {
        const valid = new Set(
            [-60, -30, 0, 30, 60].map((offset) =>
                totp.generate({ timestamp: Date.now() + offset * 1000 }),
            ),
        );
        const codes: string[] = [];
        for (let n = 0; codes.length < count; n++) {
            const code = String(n).padStart(6, '0');
            if (!valid.has(code)) codes.push(code);
        }
        return codes;
    };

    const account = async (recoveryCodes: string[] = [], { enabled = true } = {}) => {
        const username = `sfb_${uuidv4().slice(0, 8)}`;
        const { token: sessionToken } = await createTestUser(env.server, { username, password });
        const user = (await env.server.stores.user.getByUsername(username))!;
        await env.server.stores.user.update(user.id, {
            email: `${username}@example.com`,
            email_confirmed: true,
            otp_enabled: enabled,
            otp_secret: enabled ? secret : null,
            otp_recovery_codes: recoveryCodes.map(hashRecoveryCode).join(','),
        });
        const challenge = async () => {
            const first = await post('/login', { username, password });
            expect(first.status).toBe(202);
            return first.body!.otp_jwt_token as string;
        };
        const charged = () =>
            env.server.clients.redis.zcard(`rate:login-2fa-failure:${user.uuid}`);
        const cookie = `puter_auth_token=${sessionToken}`;
        return { username, user, challenge, charged, cookie, sessionToken };
    };

    const spend = async (challenge: () => Promise<string>, count = 10) => {
        const token = await challenge();
        for (const code of wrongCodes(count)) {
            expect((await post('/login/otp', { token, code })).body?.proceed).toBe(false);
        }
    };

    it('checks no more than 10 of a burst of wrong codes at /login/otp', async () => {
        const { challenge, charged } = await account();
        const token = await challenge();

        // Each Redis round trip takes its modeled latency, so the requests
        // overlap the way a burst does against a real Redis.
        const io = instrumentClientIo(env.server);
        let results: Awaited<ReturnType<typeof post>>[];
        try {
            results = await Promise.all(
                wrongCodes(40).map((code, i) =>
                    post('/login/otp', { token, code }, { userAgent: `burst-${i}` }),
                ),
            );
        } finally {
            io.restore();
        }

        const checked = results.filter((r) => r.body?.proceed === false).length;
        expect(checked).toBeGreaterThan(0);
        expect(checked).toBeLessThanOrEqual(10);
        expect(results.filter((r) => r.status === 429)).toHaveLength(40 - checked);
        // Refused reservations are taken back without waiting on it.
        await vi.waitFor(async () => expect(await charged()).toBe(checked));
    });

    it('allows 10 wrong codes one at a time, and charges nothing for a right one', async () => {
        const { challenge, charged } = await account();
        let token = await challenge();
        const codes = wrongCodes(11);

        for (const code of codes.slice(0, 3)) {
            expect((await post('/login/otp', { token, code })).body).toEqual({
                proceed: false,
            });
        }
        const right = await post('/login/otp', { token, code: totp.generate() });
        expect(right.body?.next_step).toBe('complete');
        expect(await charged()).toBe(3);

        token = await challenge();
        for (const code of codes.slice(3, 10)) {
            expect((await post('/login/otp', { token, code })).body).toEqual({
                proceed: false,
            });
        }
        expect((await post('/login/otp', { token, code: codes[10] })).status).toBe(429);
        expect((await post('/login/otp', { token, code: totp.generate() })).status).toBe(429);
        expect(await charged()).toBe(10);
    });

    it('spends the same budget on recovery codes', async () => {
        const { challenge, charged } = await account(['RECOVER1']);
        const token = await challenge();
        for (const code of wrongCodes(9)) {
            expect((await post('/login/otp', { token, code })).body?.proceed).toBe(false);
        }
        const wrong = await post('/login/recovery-code', { token, code: 'NOTACODE' });
        expect(wrong.body).toEqual({ proceed: false });
        expect(await charged()).toBe(10);

        const refused = await post('/login/recovery-code', { token, code: 'RECOVER1' });
        expect(refused.status).toBe(429);
    });

    it('spends the same budget on a WebDAV password with a wrong code suffix', async () => {
        const { username, challenge, charged } = await account();
        const statuses = await Promise.all(
            wrongCodes(30).map((code, i) => dav(username, `${password}${code}`, `dav-${i}`)),
        );
        const checked = statuses.filter((s) => s === 401).length;
        expect(checked).toBeGreaterThan(0);
        expect(checked).toBeLessThanOrEqual(10);
        // Refused reservations are taken back without waiting on it.
        await vi.waitFor(async () => expect(await charged()).toBe(checked));

        // Topped up from /login/otp, the shared budget refuses both channels.
        const token = await challenge();
        for (const code of wrongCodes(10 - checked)) {
            expect((await post('/login/otp', { token, code })).body?.proceed).toBe(false);
        }
        expect((await post('/login/otp', { token, code: totp.generate() })).status).toBe(429);
        expect(await dav(username, `${password}${totp.generate()}`, 'dav-after')).toBe(429);
    });

    it('charges nothing for a WebDAV password with the right code', async () => {
        const { username, charged } = await account();
        expect(await dav(username, `${password}${totp.generate()}`, 'dav-right')).toBe(207);
        expect(await charged()).toBe(0);
    });

    it('spends the same budget on a recovery code that turns 2FA off', async () => {
        const { user, challenge, charged } = await account(['RECOVER1', 'RECOVER2']);
        const signedIn = await post('/login/recovery-code', {
            token: await challenge(),
            code: 'RECOVER1',
        });
        expect(signedIn.body?.next_step).toBe('complete');
        const cookie = signedIn.response.headers
            .getSetCookie()
            .find((value) => value.startsWith('puter_auth_token='))!
            .split(';')[0]!;
        expect(await charged()).toBe(0);

        const wrong = await post(
            '/user-protected/disable-2fa',
            { password, code: 'NOTACODE' },
            { cookie },
        );
        expect(wrong.status).toBe(401);
        expect(await charged()).toBe(1);

        const token = await challenge();
        for (const code of wrongCodes(9)) {
            expect((await post('/login/otp', { token, code })).body?.proceed).toBe(false);
        }
        const refused = await post(
            '/user-protected/disable-2fa',
            { password, code: 'RECOVER2' },
            { cookie },
        );
        expect(refused.status).toBe(429);
        const after = await env.server.stores.user.getById(user.id, { force: true });
        expect(after!.otp_enabled).toBeTruthy();
        expect(after!.otp_recovery_codes).toBe(hashRecoveryCode('RECOVER2'));
    });

    it('lets 20 overlapping checks of a repeated right code through, as WebDAV clients send them', async () => {
        const { user, charged } = await account();
        const code = totp.generate();
        // Each check holds its slot for a moment, so all 20 overlap.
        const slowCheck = async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            return true;
        };
        const check = (repeatable?: string) =>
            Promise.allSettled(
                Array.from({ length: 20 }, () =>
                    env.server.services.signIn.checkSecondFactor(user, slowCheck, { repeatable }),
                ),
            );

        const once = await check();
        expect(once.filter((r) => r.status === 'rejected').length).toBeGreaterThan(0);
        await vi.waitFor(async () => expect(await charged()).toBe(0));

        const repeated = await check(code);
        expect(repeated.every((r) => r.status === 'fulfilled' && r.value === true)).toBe(true);
        expect(await charged()).toBe(0);
    });

    it('takes a WebDAV code it just accepted again with the budget spent, until the password changes', async () => {
        const { username, user, challenge } = await account();
        const code = totp.generate();
        expect(await dav(username, `${password}${code}`, 'dav-accept')).toBe(207);
        await spend(challenge);
        expect(await dav(username, `${password}${code}`, 'dav-again')).toBe(207);

        const changed = 'second-factor-budget-changed';
        await env.server.stores.user.update(user.id, {
            password: await bcrypt.hash(changed, 8),
        });
        expect(await dav(username, `${changed}${code}`, 'dav-changed')).toBe(429);
    });

    it('refuses a WebDAV code it just accepted, with the budget spent, once the primary has a password the cached row lacks', async () => {
        const { username, user, challenge } = await account();
        const code = totp.generate();
        expect(await dav(username, `${password}${code}`, 'dav-accept')).toBe(207);
        await spend(challenge);

        // Changed elsewhere: this process still reads the row from before.
        const cached = (await env.server.stores.user.getByUsername(username))!;
        await env.server.stores.user.update(user.id, {
            password: await bcrypt.hash('second-factor-budget-elsewhere', 8),
        });
        vi.spyOn(env.server.stores.user, 'getByUsername').mockResolvedValue(cached);
        try {
            expect(await dav(username, `${password}${code}`, 'dav-stale')).toBe(429);
        } finally {
            vi.restoreAllMocks();
        }
    });

    it('stops taking a WebDAV code it just accepted once the authenticator changes', async () => {
        const { username, user, challenge } = await account();
        const code = totp.generate();
        expect(await dav(username, `${password}${code}`, 'dav-accept')).toBe(207);
        await spend(challenge);

        await env.server.stores.user.update(user.id, {
            otp_secret: 'KRSXG5CTMVRXEZLUKN2XAZLSKNSWG4TF',
        });
        expect(await dav(username, `${password}${code}`, 'dav-changed')).toBe(429);
    });

    it('checks codes at elevation, email change, 2FA disable and the authenticator test against the same budget', async () => {
        const { challenge, charged, cookie, sessionToken } = await account();
        const wrong = await post('/auth/elevate', { code: wrongCodes(1)[0] }, { cookie });
        expect(wrong.status).toBe(401);
        expect(await charged()).toBe(1);

        await spend(challenge, 9);
        const right = () => totp.generate();
        expect((await post('/auth/elevate', { code: right() }, { cookie })).status).toBe(429);
        expect(
            (
                await post(
                    '/user-protected/change-email',
                    { password, new_email: 'elsewhere@example.com', code: right() },
                    { cookie },
                )
            ).status,
        ).toBe(429);
        expect(
            (await post('/user-protected/disable-2fa', { password, code: right() }, { cookie })).status,
        ).toBe(429);
        expect(
            (await post('/auth/configure-2fa/test', { code: right() }, { bearer: sessionToken })).status,
        ).toBe(429);
        expect(await charged()).toBe(10);
    });

    it('leaves setting 2FA up out of the budget', async () => {
        const { user, cookie, sessionToken } = await account([], { enabled: false });
        await env.server.clients.redis.zadd(
            `rate:login-2fa-failure:${user.uuid}`,
            ...Array.from({ length: 10 }, (_, i) => [Date.now(), `spent-${i}`]).flat(),
        );
        const setup = await post('/user-protected/setup-2fa', { password }, { cookie });
        expect(setup.status).toBe(200);
        const enrolled = new TOTP({ secret: setup.body!.secret as string, digits: 6, algorithm: 'SHA1' });
        const tested = await post(
            '/auth/configure-2fa/test',
            { code: enrolled.generate() },
            { bearer: sessionToken },
        );
        expect(tested.body).toEqual({ ok: true });
        const enabled = await post(
            '/auth/configure-2fa/enable',
            { code: enrolled.generate() },
            { bearer: sessionToken },
        );
        expect(enabled.status).toBe(200);
    });

    it('gives the slot back when checking a code fails', async () => {
        const { challenge, charged } = await account(['RECOVER1']);
        const token = await challenge();
        vi.spyOn(env.server.stores.user, 'consumeOtpRecoveryCode').mockRejectedValueOnce(
            new Error('database unavailable'),
        );
        const failed = await post('/login/recovery-code', { token, code: 'RECOVER1' });
        expect(failed.status).toBe(500);
        expect(await charged()).toBe(0);
    });

    it('refuses once wrong codes from other regions spend the shared window', async () => {
        const { user, challenge, charged } = await account();
        for (let i = 0; i < 10; i++) {
            await checkRateLimit(`login-2fa-failure-global:${user.uuid}`, 10, 30 * 60_000, 'kv');
        }
        const token = await challenge();
        expect((await post('/login/otp', { token, code: totp.generate() })).status).toBe(429);
        await vi.waitFor(async () => expect(await charged()).toBe(0));
    });
});
