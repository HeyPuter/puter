import { TOTP } from 'otpauth';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { instrumentClientIo } from '../../benchUtil.js';
import { hashRecoveryCode } from '../../services/auth/OTPUtil.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
} from '../../testUtil.js';

// Every TOTP and recovery code check reserves a slot in one per-account budget
// of 10 wrong codes per 30 minutes before the code is checked.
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
        { userAgent = 'budget-agent', cookie }: { userAgent?: string; cookie?: string } = {},
    ) => {
        const response = await fetch(new URL(path, env.origin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'user-agent': userAgent,
                ...(cookie ? { cookie } : {}),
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

    const account = async (recoveryCodes: string[] = []) => {
        const username = `sfb_${uuidv4().slice(0, 8)}`;
        await createTestUser(env.server, { username, password });
        const user = (await env.server.stores.user.getByUsername(username))!;
        await env.server.stores.user.update(user.id, {
            email: `${username}@example.com`,
            email_confirmed: true,
            otp_enabled: true,
            otp_secret: secret,
            otp_recovery_codes: recoveryCodes.map(hashRecoveryCode).join(','),
        });
        const challenge = async () => {
            const first = await post('/login', { username, password });
            expect(first.status).toBe(202);
            return first.body!.otp_jwt_token as string;
        };
        const charged = () =>
            env.server.clients.redis.zcard(`rate:login-2fa-failure:${user.uuid}`);
        return { username, user, challenge, charged };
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
});
