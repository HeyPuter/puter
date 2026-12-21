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

import jwt from 'jsonwebtoken';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    makeActor,
    userRelatedActor,
    viaWorkerOf,
    type Actor,
} from '../../core/actor.js';
import { PuterServer } from '../../server.js';
import { WORKER_SUBDOMAIN_PREFIX } from '../../stores/subdomain/SubdomainStore.js';
import { setupTestServer } from '../../testUtil.js';
import { testJobContext } from '../jobs/jobsTestUtil.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import { EVENTS_WORKER_SESSION_NAME } from '../events/workerRuntime.js';
import { FULL_API_ACCESS } from '../permission/consts.js';
import { AuthService, HOSTED_ASSET_COOKIES } from './AuthService.js';

function createAuthService(): AuthService {
    const [config, clients, stores, services] = [
        {},
        {},
        {},
        {},
    ] as ConstructorParameters<typeof AuthService>;
    return new AuthService(config, clients, stores, services);
}

describe('AuthService.createAccessToken', () => {
    it('rejects access-token actors so scoped tokens cannot mint broader tokens', async () => {
        const authService = createAuthService();
        const issuer: Actor = {
            user: {
                uuid: 'user-issuer',
                id: 1,
                username: 'issuer',
            },
        };
        const actor: Actor = {
            user: {
                uuid: 'user-issuer',
                id: 1,
                username: 'issuer',
            },
            accessToken: {
                uid: 'token-existing',
                issuer,
                authorized: null,
            },
        };

        await expect(
            authService.createAccessToken(actor, [['fs:abc:read']]),
        ).rejects.toMatchObject({
            statusCode: 403,
            legacyCode: 'forbidden',
        });
    });

    it('rejects when the actor has no user', async () => {
        const authService = createAuthService();
        await expect(
            authService.createAccessToken(
                { user: undefined } as unknown as Actor,
                [['fs:abc:read']],
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('rejects a full-access mint by an app-under-user actor', async () => {
        // Apps may hold scoped grants but must not be able to escalate to a
        // blanket account-wide token. This throws on actor shape, before any
        // DB / permission interaction, so the mock service is sufficient.
        const authService = createAuthService();
        const appActor = makeActor({
            user: { uuid: 'user-issuer', id: 1, username: 'issuer' },
            app: { id: 0, uid: 'app-x' },
        });
        await expect(
            authService.createAccessToken(appActor, [[FULL_API_ACCESS]]),
        ).rejects.toMatchObject({ statusCode: 403, legacyCode: 'forbidden' });
    });
});

// ── Real-server integration tests ───────────────────────────────────

describe('AuthService (integration)', () => {
    let server: PuterServer;
    let authService: AuthService;

    beforeAll(async () => {
        server = await setupTestServer();
        authService = server.services.auth as unknown as AuthService;
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const makeUser = async () => {
        const username = `as-${Math.random().toString(36).slice(2, 10)}`;
        const u = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: false,
        });
        return u;
    };

    const makeDebugApp = async (): Promise<string> => {
        const uid = `app-${uuidv4()}`;
        await server.clients.db.write(
            'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
            [uid, `n-${uid}`, `t-${uid}`, `https://${uid}.example/`, 1],
        );
        return uid;
    };

    describe('createDebugAppToken', () => {
        it('mints an app-under-user token on its own expiring, hidden session', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const { token, sessionUuid, expiresAt } =
                await authService.createDebugAppToken(
                    user as never,
                    { uid: appUid },
                    {
                        ttlSeconds: 3600,
                        label: 'debug',
                        meta: { debug_admin_username: 'op' },
                    },
                );

            // Its own dedicated row, not reusing a kind='app' session.
            const row = (
                (await server.clients.db.read(
                    'SELECT `kind`, `app_uid`, `expires_at` FROM `sessions` WHERE `uuid` = ?',
                    [sessionUuid],
                )) as Array<Record<string, unknown>>
            )[0];
            expect(row?.kind).toBe('debug_app');
            expect(row?.app_uid).toBe(appUid);
            expect(Number(row?.expires_at)).toBeGreaterThan(
                Math.floor(Date.now() / 1000) + 3500,
            );
            expect(expiresAt).toBeGreaterThan(Date.now() + 3500 * 1000);

            // Authenticates as the user acting in the app.
            const { actor } = await authService.authenticate(token);
            expect(actor?.user.uuid).toBe(user.uuid);
            expect(actor?.app?.uid).toBe(appUid);

            // Hidden from the user's own session list.
            const listed = await authService.listSessions({
                user: { id: user.id },
            } as Actor);
            expect(listed.some((s) => s.uuid === sessionUuid)).toBe(false);
        });

        it('carries an exp, so the token lapses on its own', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const { token } = await authService.createDebugAppToken(
                user as never,
                { uid: appUid },
                { ttlSeconds: 1234 },
            );
            const claims = server.services.token.verify('auth', token) as {
                iat: number;
                exp: number;
            };
            expect(claims.exp - claims.iat).toBe(1234);
        });

        it('records no activity for the user', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const { token } = await authService.createDebugAppToken(
                user as never,
                { uid: appUid },
                { ttlSeconds: 600 },
            );
            const touch = vi.spyOn(server.stores.session, 'touch');
            try {
                const ctx = { ip: '9.9.9.9', userAgent: 'debug' };
                expect(
                    (await authService.authenticate(token, ctx)).actor,
                ).toBeTruthy();
                expect(touch).not.toHaveBeenCalled();
            } finally {
                touch.mockRestore();
            }
        });

        it('is evicted by a password reset', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const { token } = await authService.createDebugAppToken(
                user as never,
                { uid: appUid },
                { ttlSeconds: 600 },
            );
            await authService.revokeInteractiveSessionsForUserId(user.id);
            const result = await authService.authenticate(token);
            expect(result.actor).toBeUndefined();
            expect(result.reauth).toEqual({ reason: 'session_revoked' });
        });
    });

    describe('getUserAppToken from server-side code or a debug session', () => {
        const claims = (token: string) =>
            server.services.token.verify('auth', token) as Record<
                string,
                unknown
            >;
        const asActor = async (token: string) =>
            (await authService.authenticate(token)).actor!;
        /** A deployed worker's name and subdomain row. */
        const deployed = async (userId: number) => {
            const name = `wk-${uuidv4().slice(0, 8)}`;
            const { uuid } = await server.stores.subdomain.create({
                userId,
                subdomain: `${WORKER_SUBDOMAIN_PREFIX}${name}`,
            });
            return { name, workerUid: String(uuid) };
        };

        it('marks a token a user-scoped worker mints, and the actor it authenticates as', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const { name, workerUid } = await deployed(user.id);
            const { token } = await authService.createWorkerSessionToken(
                makeActor({ user }),
                user,
                name,
                {},
                { workerUid },
            );
            const minted = await authService.getUserAppToken(
                await asActor(token),
                appUid,
            );
            expect(claims(minted).via_worker).toBe(true);
            const actor = await asActor(minted);
            expect(actor.session?.kind).toBe('app');
            expect(viaWorkerOf(actor)).toBe(true);
        });

        it('marks a token an app worker mints for its own app, and one minted from that', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const { name, workerUid } = await deployed(user.id);
            const worker = await authService.createWorkerAppToken(
                makeActor({ user }),
                appUid,
                name,
                { workerUid },
            );
            const minted = await authService.getUserAppToken(
                await asActor(worker),
                appUid,
            );
            expect(claims(minted).via_worker).toBe(true);
            const again = await authService.getUserAppToken(
                await asActor(minted),
                appUid,
            );
            expect(viaWorkerOf(await asActor(again))).toBe(true);
            const access = await authService.createAccessToken(
                await asActor(minted),
                [['service:puter-kvstore:ii:puter-kvstore']],
            );
            expect(viaWorkerOf(await asActor(access))).toBe(true);
        });

        it('leaves a token the person`s own session mints unmarked', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const minted = await authService.getUserAppToken(
                makeActor({ user }),
                appUid,
            );
            expect(claims(minted).via_worker).toBeUndefined();
            expect(viaWorkerOf(await asActor(minted))).toBe(false);
        });

        it('reissues a debug token on its own session, expiring with it', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const { token, sessionUuid, expiresAt } =
                await authService.createDebugAppToken(
                    user as never,
                    { uid: appUid },
                    { ttlSeconds: 600 },
                );
            const minted = await authService.getUserAppToken(
                await asActor(token),
                appUid,
            );
            expect(claims(minted).session_uid).toBe(sessionUuid);
            expect(claims(minted).exp).toBe(Math.floor(expiresAt / 1000));
            expect((await asActor(minted)).session?.kind).toBe('debug_app');
        });
    });

    describe('the interactive claim on app tokens', () => {
        const claims = (token: string) =>
            server.services.token.verify('auth', token) as Record<
                string,
                unknown
            >;
        const asActor = async (token: string) =>
            (await authService.authenticate(token)).actor!;
        const webActor = async (user: Parameters<typeof authService.createSessionToken>[0]) =>
            asActor((await authService.createSessionToken(user, {})).token);
        const deployed = async (userId: number) => {
            const name = `wk-${uuidv4().slice(0, 8)}`;
            const { uuid } = await server.stores.subdomain.create({
                userId,
                subdomain: `${WORKER_SUBDOMAIN_PREFIX}${name}`,
            });
            return { name, workerUid: String(uuid) };
        };

        it('is set from the person`s web session and kept on every reissue', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const minted = await authService.getUserAppToken(
                await webActor(user),
                appUid,
            );
            expect(claims(minted).interactive).toBe(true);
            const actor = await asActor(minted);
            expect(actor.interactive).toBe(true);
            const again = await authService.getUserAppToken(actor, appUid);
            expect(claims(again).interactive).toBe(true);
            expect((await asActor(again)).interactive).toBe(true);
        });

        it('is never set by server-side code, a handler, an access token or an unmarked token', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const unmarked = await authService.getUserAppToken(
                makeActor({ user }),
                appUid,
            );
            const marked = await authService.getUserAppToken(
                await webActor(user),
                appUid,
            );
            const handler = {
                ...(await asActor(marked)),
                handlerDepth: 1,
            } as Actor;
            const access = await authService.createAccessToken(
                await asActor(marked),
                [['service:puter-kvstore:ii:puter-kvstore']],
            );
            const issuers: Array<[string, Actor]> = [
                ['no session', makeActor({ user })],
                ['an unmarked app token', await asActor(unmarked)],
                ['an events handler', handler],
                ['an access token', await asActor(access)],
            ];
            for (const [name, issuer] of issuers) {
                let minted: string;
                try {
                    minted = await authService.getUserAppToken(issuer, appUid);
                } catch {
                    // Refused outright, as an access token's mint is.
                    expect(name).toBe('an access token');
                    continue;
                }
                expect([name, claims(minted).interactive]).toEqual([
                    name,
                    undefined,
                ]);
                expect([name, (await asActor(minted)).interactive]).toEqual([
                    name,
                    undefined,
                ]);
            }
        });

        it('is never set by a worker, nor on a debug session', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const { name, workerUid } = await deployed(user.id);
            const { token: userWorker } =
                await authService.createWorkerSessionToken(
                    await webActor(user),
                    user,
                    name,
                    {},
                    { workerUid },
                );
            const appWorker = await authService.createWorkerAppToken(
                await webActor(user),
                appUid,
                name,
                { workerUid },
            );
            const { token: debug } = await authService.createDebugAppToken(
                user as never,
                { uid: appUid },
                { ttlSeconds: 600 },
            );
            for (const token of [appWorker, debug]) {
                expect(claims(token).interactive).toBeUndefined();
            }
            for (const token of [userWorker, appWorker, debug]) {
                const minted = await authService.getUserAppToken(
                    await asActor(token),
                    appUid,
                );
                expect(claims(minted).interactive).toBeUndefined();
            }
        });

        it('keeps an app worker`s actor classed as a worker once it acts as the user', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const { name, workerUid } = await deployed(user.id);
            const appWorker = await authService.createWorkerAppToken(
                makeActor({ user }),
                appUid,
                name,
                { workerUid },
            );
            const actor = await asActor(appWorker);
            expect(actor.viaWorker).toBeFalsy();
            expect(viaWorkerOf(userRelatedActor(actor))).toBe(true);
        });
    });

    describe('authenticateFromToken', () => {
        it('returns null for a malformed/unverifiable token', async () => {
            const actor = await authService.authenticateFromToken('not-a-jwt');
            expect(actor).toBeNull();
        });

        it('returns null for a JWT signed with the wrong kind', async () => {
            // Sign with the `otp` kind — `authenticateFromToken` calls
            // `verify('auth', ...)` so a different-kind token fails verify
            // and falls through to null.
            const otpJwt = server.services.token.sign(
                'otp',
                { user_uid: uuidv4(), purpose: 'something' },
                { expiresIn: '5m' },
            );
            const actor = await authService.authenticateFromToken(otpJwt);
            expect(actor).toBeNull();
        });

        it('returns null for a legacy token (no `type` field)', async () => {
            const legacyJwt = server.services.token.sign(
                'auth',
                { user_uid: uuidv4() },
                { expiresIn: '5m' },
            );
            expect(
                await authService.authenticateFromToken(legacyJwt),
            ).toBeNull();
        });

        it('returns null for a session token whose session row is gone', async () => {
            const fakeSessionJwt = server.services.token.sign('auth', {
                type: 'session',
                version: '0.0.0',
                uuid: uuidv4(),
                user_uid: uuidv4(),
            });
            expect(
                await authService.authenticateFromToken(fakeSessionJwt),
            ).toBeNull();
        });

        it('resolves a real session token to a user actor', async () => {
            const user = await makeUser();
            const { token } = await authService.createSessionToken(user, {});
            const actor = await authService.authenticateFromToken(token);
            expect(actor).toBeTruthy();
            expect(actor!.user.uuid).toBe(user.uuid);
            expect(actor!.session?.uid).toBeTruthy();
        });

        it('returns null for an app-under-user token referencing a missing user', async () => {
            const jwt = server.services.token.sign('auth', {
                type: 'app-under-user',
                version: '0.0.0',
                user_uid: uuidv4(),
                app_uid: 'app-doesnotexist',
            });
            expect(await authService.authenticateFromToken(jwt)).toBeNull();
        });
    });

    describe('signedSessionClaims', () => {
        it('names the user and session of a session token', async () => {
            const user = await makeUser();
            const { token, session } = await authService.createSessionToken(
                user,
                {},
            );
            expect(authService.signedSessionClaims(token)).toEqual({
                userUid: user.uuid,
                sessionUuid: (session as { uuid: string }).uuid,
            });
        });

        it('names the app too for an app token', async () => {
            const user = await makeUser();
            const appUid = `app-${uuidv4()}`;
            const sessionUuid = uuidv4();
            const token = server.services.token.sign('auth', {
                type: 'app-under-user',
                version: '2',
                user_uid: user.uuid,
                app_uid: appUid,
                session_uid: sessionUuid,
            });
            expect(authService.signedSessionClaims(token)).toEqual({
                userUid: user.uuid,
                sessionUuid,
                appUid,
            });
        });

        it('reads the session from `uuid` on a token without `session_uid`', () => {
            const [userUid, sessionUuid] = [uuidv4(), uuidv4()];
            const token = server.services.token.sign('auth', {
                type: 'gui',
                version: '0.0.0',
                uuid: sessionUuid,
                user_uid: userUid,
            });
            expect(authService.signedSessionClaims(token)).toEqual({
                userUid,
                sessionUuid,
            });
        });

        it('returns null for worker, access, expired, tampered and session-less tokens', async () => {
            const user = await makeUser();
            const accessToken = await authService.createAccessToken(
                {
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                } as Actor,
                [[`user:${user.uuid}:email:read`]],
            );
            const sign = (claims: Record<string, unknown>, expiresIn?: number) =>
                server.services.token.sign(
                    'auth',
                    claims,
                    expiresIn === undefined ? undefined : { expiresIn },
                );
            const sessionUuid = uuidv4();
            const session = {
                type: 'session',
                version: '2',
                uuid: sessionUuid,
                session_uid: sessionUuid,
                user_uid: user.uuid,
            };
            const valid = sign(session);
            for (const token of [
                accessToken,
                sign({ ...session, worker: true, worker_name: 'w' }),
                sign({
                    type: 'app-under-user',
                    version: '2',
                    user_uid: user.uuid,
                    app_uid: `app-${uuidv4()}`,
                }),
                sign(session, -120),
                `${valid.slice(0, -4)}AAAA`,
                'not-a-jwt',
            ]) {
                expect(authService.signedSessionClaims(token)).toBeNull();
            }
        });
    });

    // ── Rich `authenticate()` result shape ──────────────────────────

    describe('authenticate (reauth signal)', () => {
        it('returns { actor } for a healthy v2 session token', async () => {
            const user = await makeUser();
            const { token } = await authService.createSessionToken(user, {});
            const result = await authService.authenticate(token);
            expect(result.actor?.user.uuid).toBe(user.uuid);
            expect(result.reauth).toBeUndefined();
            expect(result.invalid).toBeUndefined();
        });

        it('returns { reauth: session_revoked } when the row is soft-revoked', async () => {
            const user = await makeUser();
            const { token, session } = await authService.createSessionToken(
                user,
                {},
            );
            await server.stores.session.removeByUuid(
                (session as { uuid: string }).uuid,
            );
            const result = await authService.authenticate(token);
            expect(result.actor).toBeUndefined();
            expect(result.reauth).toEqual({
                reason: 'session_revoked',
                auth_id: user.uuid,
            });
        });

        it('returns { reauth: session_expired } when expires_at is in the past', async () => {
            const user = await makeUser();
            const { token, session } = await authService.createSessionToken(
                user,
                {},
            );
            // Backdate expires_at directly — the mint path sets it
            // 30d in the future, so we have to forcibly age it for the
            // test.
            await server.clients.db.write(
                'UPDATE `sessions` SET `expires_at` = ? WHERE `uuid` = ?',
                [
                    Math.floor(Date.now() / 1000) - 60,
                    (session as { uuid: string }).uuid,
                ],
            );
            // Invalidate the cached row so getByUuidAny re-reads from DB.
            await server.clients.redis.del(
                `sessions:v2:uuid:${(session as { uuid: string }).uuid}`,
            );
            const result = await authService.authenticate(token);
            expect(result.actor).toBeUndefined();
            expect(result.reauth).toEqual({
                reason: 'session_expired',
                auth_id: user.uuid,
            });
        });

        it('ends an access token with the session it was minted under', async () => {
            const user = await makeUser();
            const accessToken = await authService.createAccessToken(
                {
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                } as Actor,
                [[`user:${user.uuid}:email:read`]],
            );
            const { session_uid: tokenRow } = server.services.token.verify(
                'auth',
                accessToken,
            ) as { session_uid: string };
            const parentOf = async () => {
                const { session } = await authService.createSessionToken(
                    user,
                    {},
                );
                const parent = (session as { uuid: string }).uuid;
                await server.clients.db.write(
                    'UPDATE `sessions` SET `parent_session_id` = ? WHERE `uuid` = ?',
                    [parent, tokenRow],
                );
                await server.clients.redis.del(`sessions:v2:uuid:${tokenRow}`);
                return parent;
            };
            const reauthOf = async () =>
                (await authService.authenticate(accessToken)).reauth;

            const expiring = await parentOf();
            expect(
                (await authService.authenticate(accessToken)).actor,
            ).toBeTruthy();
            await server.clients.db.write(
                'UPDATE `sessions` SET `expires_at` = ? WHERE `uuid` = ?',
                [Math.floor(Date.now() / 1000) - 60, expiring],
            );
            await server.clients.redis.del(`sessions:v2:uuid:${expiring}`);
            expect(await reauthOf()).toEqual({ reason: 'session_expired' });

            await authService.revokeSession(await parentOf());
            expect(await reauthOf()).toEqual({ reason: 'session_revoked' });

            const gone = await parentOf();
            await server.clients.db.write(
                'DELETE FROM `sessions` WHERE `uuid` = ?',
                [gone],
            );
            await server.clients.redis.del(`sessions:v2:uuid:${gone}`);
            expect(await reauthOf()).toEqual({ reason: 'session_revoked' });
        });

        it('returns { invalid } for a token that is not v2', async () => {
            // v1 is fully removed: nothing but `kid: 'v2'` can verify, and an
            // unrecognizable token is an ordinary invalid token — no reauth hint.
            const result = await authService.authenticate('not-a-jwt');
            expect(result.invalid).toBe(true);
            expect(result.actor).toBeUndefined();
            expect(result.reauth).toBeUndefined();
        });

        it('returns { invalid } for a v2-routed token with a bad signature', async () => {
            const forged = jwt.sign({ t: 's', uu: 'nope' }, 'wrong-secret', {
                keyid: 'v2',
            });
            const result = await authService.authenticate(forged);
            expect(result.invalid).toBe(true);
            expect(result.actor).toBeUndefined();
            expect(result.reauth).toBeUndefined();
        });

        it('a v1-signed session token resolves no actor and no reauth signal (v1 fully removed)', async () => {
            // The user's row and session are perfectly healthy; it is the token
            // format that is retired, so the answer is a plain invalid token —
            // no actor, no reauth hint.
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const legacyJwt = jwt.sign(
                {
                    // v1 compression: type=session → t='s', uuid → u, user_uid → uu
                    t: 's',
                    u: Buffer.from(
                        (session as { uuid: string }).uuid.replace(/-/g, ''),
                        'hex',
                    ).toString('base64'),
                    uu: Buffer.from(
                        user.uuid.replace(/-/g, ''),
                        'hex',
                    ).toString('base64'),
                },
                'dev-jwt-secret-change-me',
            );
            const result = await authService.authenticate(legacyJwt);
            expect(result.invalid).toBe(true);
            expect(result.actor).toBeUndefined();
            expect(result.reauth).toBeUndefined();
        });

        it('takeover regression: a forged no-kid token naming a victim uuid mints no reauth/actor', async () => {
            // Previously, a v1-shaped token's unverified auth_id/user_uid was
            // trusted as a reauth hint, letting an attacker who knows a victim's
            // uuid mint a forged token and get a `reauth_token` for that
            // identity. v1 is fully removed: this must resolve to a plain
            // invalid token, nothing else.
            const victim = await makeUser();
            const forged = jwt.sign(
                { auth_id: victim.uuid },
                'attacker-controlled-secret',
            );
            const result = await authService.authenticate(forged);
            expect(result.invalid).toBe(true);
            expect(result.actor).toBeUndefined();
            expect(result.reauth).toBeUndefined();
        });

        // ── App-under-user verify path ─────────────────────────────

        // Helper: insert a minimal app row so the verify path's
        // `stores.app.getByUid(decoded.app_uid)` lookup succeeds. Without
        // a real row the verify falls through to `{ invalid: true }`
        // before it ever checks the session state we want to test.
        const makeApp = async (): Promise<string> => {
            const uid = `app-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
                [uid, `n-${uid}`, `t-${uid}`, `https://${uid}.example/`, 1],
            );
            return uid;
        };

        it('app-under-user: returns reauth.session_revoked when the app session is revoked', async () => {
            const user = await makeUser();
            const appUid = await makeApp();
            const appToken = await authService.getUserAppToken(
                {
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                } as Actor,
                appUid,
            );
            // Pull the session_uid claim out of the JWT so we revoke
            // the exact row the verify path will look up.
            const decoded = server.services.token.verify('auth', appToken) as {
                session_uid: string;
            };
            await server.stores.session.removeByUuid(decoded.session_uid);

            const result = await authService.authenticate(appToken);
            expect(result.actor).toBeUndefined();
            // No `auth_id`: a reauth token is only ever minted for the
            // user's own session/GUI token, never an app token.
            expect(result.reauth).toEqual({ reason: 'session_revoked' });
        });

        it('app-under-user: returns reauth.session_expired when the app session expires_at is in the past', async () => {
            const user = await makeUser();
            const appUid = await makeApp();
            const appToken = await authService.getUserAppToken(
                {
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                } as Actor,
                appUid,
            );
            const decoded = server.services.token.verify('auth', appToken) as {
                session_uid: string;
            };
            await server.clients.db.write(
                'UPDATE `sessions` SET `expires_at` = ? WHERE `uuid` = ?',
                [Math.floor(Date.now() / 1000) - 60, decoded.session_uid],
            );
            await server.clients.redis.del(
                `sessions:v2:uuid:${decoded.session_uid}`,
            );

            const result = await authService.authenticate(appToken);
            expect(result.actor).toBeUndefined();
            expect(result.reauth).toEqual({ reason: 'session_expired' });
        });

        // ── Access-token verify path ───────────────────────────────

        it('access-token: returns reauth.session_revoked when the access-token session is revoked', async () => {
            const user = await makeUser();
            // Use the auto-implicated `user:<own-uuid>:email:read`
            // permission so the createAccessToken permission-subset
            // check passes without a separate grant; the permission
            // identity isn't what this test exercises.
            const accessToken = await authService.createAccessToken(
                {
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                } as Actor,
                [[`user:${user.uuid}:email:read`]],
            );
            const decoded = server.services.token.verify(
                'auth',
                accessToken,
            ) as { session_uid: string };
            await server.stores.session.removeByUuid(decoded.session_uid);

            const result = await authService.authenticate(accessToken);
            expect(result.actor).toBeUndefined();
            // No `auth_id`: access tokens never get a reauth token.
            expect(result.reauth).toEqual({ reason: 'session_revoked' });
        });

        it('access-token: returns reauth.session_expired when the access-token session expires_at is in the past', async () => {
            const user = await makeUser();
            // Pass a short expiresIn so the row gets a non-NULL
            // expires_at to start with — the verify path's expired-row
            // check only fires when expires_at is non-NULL.
            const accessToken = await authService.createAccessToken(
                {
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                } as Actor,
                [[`user:${user.uuid}:email:read`]],
                { expiresIn: '1h' },
            );
            const decoded = server.services.token.verify(
                'auth',
                accessToken,
            ) as { session_uid: string };
            await server.clients.db.write(
                'UPDATE `sessions` SET `expires_at` = ? WHERE `uuid` = ?',
                [Math.floor(Date.now() / 1000) - 60, decoded.session_uid],
            );
            await server.clients.redis.del(
                `sessions:v2:uuid:${decoded.session_uid}`,
            );

            const result = await authService.authenticate(accessToken);
            expect(result.actor).toBeUndefined();
            expect(result.reauth).toEqual({ reason: 'session_expired' });
        });

        it('a revoked worker session gets no auth_id even though it rides the session token type', async () => {
            const user = await makeUser();
            const actor: Actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            };
            const { token, session } =
                await authService.createWorkerSessionToken(
                    actor,
                    user,
                    `w-${uuidv4()}`,
                );
            await server.stores.session.removeByUuid(
                (session as { uuid: string }).uuid,
            );

            const result = await authService.authenticate(token);
            expect(result.actor).toBeUndefined();
            expect(result.reauth).toEqual({ reason: 'session_revoked' });
        });
    });

    describe('createSessionToken / createGuiToken / createSessionTokenForSession', () => {
        it('creates a session and signs verifiable session+GUI tokens', async () => {
            const user = await makeUser();
            const out = await authService.createSessionToken(user, {
                user_agent: 'test',
            });
            expect(out.session).toBeTruthy();
            expect(typeof out.token).toBe('string');
            expect(typeof out.gui_token).toBe('string');
            // Tokens differ — session vs. GUI type.
            expect(out.token).not.toBe(out.gui_token);

            const sessionDecoded = server.services.token.verify(
                'auth',
                out.token,
            ) as {
                type: string;
            };
            expect(sessionDecoded.type).toBe('session');
            const guiDecoded = server.services.token.verify(
                'auth',
                out.gui_token,
            ) as { type: string };
            expect(guiDecoded.type).toBe('gui');
        });

        it('createGuiToken signs a gui token bound to a user + session uuid', async () => {
            const user = await makeUser();
            // Auth-token uuid fields go through UUID compression in the
            // signer, so a literal non-UUID string here would round-trip
            // back as garbage. Always pass real UUIDs.
            const sessionUuid = uuidv4();
            const token = authService.createGuiToken(user, sessionUuid);
            const decoded = server.services.token.verify('auth', token) as {
                type: string;
                user_uid: string;
                uuid: string;
            };
            expect(decoded.type).toBe('gui');
            expect(decoded.user_uid).toBe(user.uuid);
            expect(decoded.uuid).toBe(sessionUuid);
        });

        it('createSessionTokenForSession signs a session token bound to a user + session uuid', async () => {
            const user = await makeUser();
            const token = authService.createSessionTokenForSession(
                user,
                uuidv4(),
            );
            const decoded = server.services.token.verify('auth', token) as {
                type: string;
            };
            expect(decoded.type).toBe('session');
        });
    });

    describe('removeSessionByToken', () => {
        it('is a no-op on a malformed token (does not throw)', async () => {
            await expect(
                authService.removeSessionByToken('not-a-jwt'),
            ).resolves.toBeUndefined();
        });

        it('is a no-op on a token whose type is neither session nor gui', async () => {
            const otpJwt = server.services.token.sign(
                'auth',
                {
                    type: 'access-token',
                    token_uid: uuidv4(),
                    user_uid: uuidv4(),
                },
                { expiresIn: '5m' },
            );
            await expect(
                authService.removeSessionByToken(otpJwt),
            ).resolves.toBeUndefined();
        });

        it('removes the underlying session row for a valid session token', async () => {
            const user = await makeUser();
            const { token, session } = await authService.createSessionToken(
                user,
                {},
            );
            const sessionUuid = (session as { uuid: string }).uuid;
            // Sanity-check the row exists.
            expect(
                await server.stores.session.getByUuid(sessionUuid),
            ).toBeTruthy();

            await authService.removeSessionByToken(token);
            expect(
                await server.stores.session.getByUuid(sessionUuid),
            ).toBeFalsy();
        });
    });

    describe('listSessions / revokeSession', () => {
        it('listSessions returns [] for an actor without a user.id', async () => {
            const rows = await authService.listSessions({
                user: { id: undefined },
            } as unknown as Actor);
            expect(rows).toEqual([]);
        });

        it('listSessions returns rows for the actor and flags the current one', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {
                user_agent: 'agent',
            });
            const sessionUuid = (session as { uuid: string }).uuid;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
                session: { uid: sessionUuid },
            } as unknown as Actor;
            const rows = await authService.listSessions(actor);
            expect(rows.length).toBeGreaterThan(0);
            const match = rows.find(
                (r) => (r as { uuid: string }).uuid === sessionUuid,
            );
            expect(match).toBeTruthy();
            expect((match as { current: boolean }).current).toBe(true);
        });

        it('listSessions leaves out a session revoked moments ago while the replica still shows it live', async () => {
            const user = await makeUser();
            const kept = (await authService.createSessionToken(user, {}))
                .session as { uuid: string };
            const revoked = (await authService.createSessionToken(user, {}))
                .session as { uuid: string };
            const db = server.clients.db;
            const beforeRevoke = await db.read(
                'SELECT * FROM `sessions` WHERE `user_id` IN (?) AND `revoked_at` IS NULL',
                [user.id],
            );
            await authService.revokeSession(revoked.uuid);

            // SQLite's pread goes through read; keep it on the real rows.
            const realRead = db.read.bind(db);
            const primary = vi
                .spyOn(db, 'pread')
                .mockImplementation(async (sql, params) =>
                    realRead(sql, params),
                );
            const lagging = vi
                .spyOn(db, 'read')
                .mockImplementation(async (sql, params) =>
                    String(sql).includes('WHERE `user_id` IN')
                        ? beforeRevoke
                        : realRead(sql, params),
                );
            try {
                const uuids = (
                    await authService.listSessions({
                        user: { id: user.id, uuid: user.uuid },
                    } as unknown as Actor)
                ).map((row) => (row as { uuid: string }).uuid);
                expect(uuids).toContain(kept.uuid);
                expect(uuids).not.toContain(revoked.uuid);
            } finally {
                lagging.mockRestore();
                primary.mockRestore();
            }
        });

        it('listSessions includes a session created moments ago that the replica has not seen yet', async () => {
            const user = await makeUser();
            const db = server.clients.db;
            const beforeCreate = await db.read(
                'SELECT * FROM `sessions` WHERE `user_id` IN (?) AND `revoked_at` IS NULL',
                [user.id],
            );
            const created = (await authService.createSessionToken(user, {}))
                .session as { uuid: string };

            // SQLite's pread goes through read; keep it on the real rows.
            const realRead = db.read.bind(db);
            const primary = vi
                .spyOn(db, 'pread')
                .mockImplementation(async (sql, params) =>
                    realRead(sql, params),
                );
            const lagging = vi
                .spyOn(db, 'read')
                .mockImplementation(async (sql, params) =>
                    String(sql).includes('WHERE `user_id` IN')
                        ? beforeCreate
                        : realRead(sql, params),
                );
            try {
                const uuids = (
                    await authService.listSessions({
                        user: { id: user.id, uuid: user.uuid },
                    } as unknown as Actor)
                ).map((row) => (row as { uuid: string }).uuid);
                expect(uuids).toContain(created.uuid);
            } finally {
                lagging.mockRestore();
                primary.mockRestore();
            }
        });

        it('listSessions keeps a session renamed moments ago, under its new label', async () => {
            const user = await makeUser();
            const session = (await authService.createSessionToken(user, {}))
                .session as { uuid: string };
            const actor = {
                user: { id: user.id, uuid: user.uuid },
            } as unknown as Actor;
            await authService.setSessionLabel(actor, session.uuid, 'Laptop');

            const listed = (await authService.listSessions(actor)).find(
                (row) => (row as { uuid: string }).uuid === session.uuid,
            );
            expect(listed).toMatchObject({ label: 'Laptop' });
        });

        it('revokeSession drops the grants of a token minted under a derived web session', async () => {
            const user = await makeUser();
            const root = (await authService.createSessionToken(user, {}))
                .session as { uuid: string };
            const sessions = server.stores.session;
            const page = await sessions.create(user.id, {
                kind: 'web',
                parent_session_id: root.uuid,
            });
            const tokenUid = uuidv4();
            await sessions.create(user.id, {
                kind: 'access_token',
                parent_session_id: page.uuid,
                access_token_uid: tokenUid,
            });
            const permissions = server.stores.permission;
            await permissions.insertAccessTokenPerms(
                tokenUid,
                { userId: user.id, appId: null },
                [{ permission: 'driver:puter-kvstore' }],
            );
            expect(await permissions.listAccessTokenPerms(tokenUid)).toEqual([
                'driver:puter-kvstore',
            ]);

            await authService.revokeSession(root.uuid);

            expect(await permissions.listAccessTokenPerms(tokenUid)).toEqual(
                [],
            );
        });

        it('revokeSession removes the session row', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const sessionUuid = (session as { uuid: string }).uuid;
            await authService.revokeSession(sessionUuid);
            expect(
                await server.stores.session.getByUuid(sessionUuid),
            ).toBeFalsy();
        });

        describe('listSessions and expiry', () => {
            const nowS = () => Math.floor(Date.now() / 1000);

            const listedUuids = async (user: { id: number }) =>
                (await authService.listSessions({ user } as Actor)).map(
                    (r) => (r as { uuid: string }).uuid,
                );

            it.each(['web', 'app', 'access_token'])(
                'leaves out an expired %s session and lists a live one',
                async (kind) => {
                    const user = await makeUser();
                    const sessions = server.stores.session;
                    const live = await sessions.create(user.id, {
                        kind,
                        expires_at: nowS() + 3600,
                    });
                    const expired = await sessions.create(user.id, {
                        kind,
                        expires_at: nowS() - 1,
                    });

                    const uuids = await listedUuids(user);
                    expect(uuids).toContain(live.uuid);
                    expect(uuids).not.toContain(expired.uuid);
                },
            );

            it('leaves out a token whose parent session has expired or is gone', async () => {
                const user = await makeUser();
                const sessions = server.stores.session;
                const token = (parent: string) =>
                    sessions.create(user.id, {
                        kind: 'access_token',
                        parent_session_id: parent,
                        expires_at: nowS() + 3600,
                    });
                const liveParent = await sessions.create(user.id);
                const expiredParent = await sessions.create(user.id, {
                    expires_at: nowS() - 1,
                });
                const listed = await token(liveParent.uuid);
                const underExpired = await token(expiredParent.uuid);
                const underMissing = await token(uuidv4());

                const uuids = await listedUuids(user);
                expect(uuids).toContain(liveParent.uuid);
                expect(uuids).toContain(listed.uuid);
                expect(uuids).not.toContain(expiredParent.uuid);
                expect(uuids).not.toContain(underExpired.uuid);
                expect(uuids).not.toContain(underMissing.uuid);
            });
        });

        it('listSessions excludes kind="asset" rows', async () => {
            // Asset rows are per-cookie children of `web` rows, revoked
            // transitively via the cascade — surfacing them in the
            // manage-sessions UI as standalone entries would be confusing.
            const user = await makeUser();
            const { session: webSession } =
                await authService.createSessionToken(user, {});
            const webUuid = (webSession as { uuid: string }).uuid;
            const assetRow = await server.stores.session.create(user.id, {
                kind: 'asset',
                parent_session_id: webUuid,
            });
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
                session: { uid: webUuid },
            } as unknown as Actor;
            const rows = await authService.listSessions(actor);
            expect(
                rows.find(
                    (r) =>
                        (r as { uuid: string }).uuid ===
                        (assetRow as { uuid: string }).uuid,
                ),
            ).toBeUndefined();
            expect(
                rows.find((r) => (r as { uuid: string }).uuid === webUuid),
            ).toBeTruthy();
        });

        it('listSessions enriches rows with kind / expires_at / last_ip / created_via', async () => {
            // Manage-sessions GUI keys on these fields to render the rich
            // row layout (kind badge, IP, expires-in). Lock the shape so
            // future GUI work can rely on them.
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {
                user_agent: 'shape-probe',
                ip: '203.0.113.7',
            });
            const sessionUuid = (session as { uuid: string }).uuid;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
                session: { uid: sessionUuid },
            } as unknown as Actor;
            const rows = await authService.listSessions(actor);
            const row = rows.find(
                (r) => (r as { uuid: string }).uuid === sessionUuid,
            ) as Record<string, unknown> | undefined;
            expect(row).toBeTruthy();
            expect(row!.kind).toBe('web');
            expect(typeof row!.created_at).toBe('number');
            expect(typeof row!.last_activity).toBe('number');
            expect(row!.expires_at).toEqual(expect.any(Number));
            expect(row!.last_ip).toBe('203.0.113.7');
            // app_uid / app are null for web rows; present for app rows.
            expect(row!.app_uid).toBeNull();
            expect(row!.app).toBeNull();
            // parent_session_id is null for top-level web rows but the
            // field must be present so the GUI tree-builder can key on
            // it; same for last_user_agent (powers UA→browser/OS render).
            expect(row!).toHaveProperty('parent_session_id');
            expect(row!.parent_session_id).toBeNull();
            expect(row!).toHaveProperty('last_user_agent');
        });

        it('listSessions surfaces parent_session_id and last_user_agent for derived rows', async () => {
            // GUI tree-nesting (PUT-1025) reads `parent_session_id` to
            // attach children under the right parent; the UA parser
            // reads `last_user_agent`. If either drops out of the
            // projection the GUI degrades to a flat list with no client
            // label.
            const user = await makeUser();
            const { session: parent } = await authService.createSessionToken(
                user,
                { ip: '198.51.100.1', user_agent: 'parent-ua' },
            );
            const parentUuid = (parent as { uuid: string }).uuid;
            const child = await server.stores.session.create(user.id, {
                kind: 'app',
                parent_session_id: parentUuid,
                last_user_agent: 'child-ua',
                last_ip: '198.51.100.2',
            });
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
                session: { uid: parentUuid },
            } as unknown as Actor;
            const rows = await authService.listSessions(actor);
            const childRow = rows.find(
                (r) =>
                    (r as { uuid: string }).uuid ===
                    (child as { uuid: string }).uuid,
            ) as Record<string, unknown> | undefined;
            expect(childRow).toBeTruthy();
            expect(childRow!.parent_session_id).toBe(parentUuid);
            expect(childRow!.last_user_agent).toBe('child-ua');
        });

        it('listSessions joins kind="app" rows with the apps table', async () => {
            // App rows carry an `app_uid`; AuthService.listSessions does a
            // batch lookup against the apps table so the GUI doesn't need a
            // second round trip. If the app row exists, the response
            // includes a non-null `app: { uid, name, title, icon }`.
            const user = await makeUser();
            const appUid = `app-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `icon`, `description`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [
                    appUid,
                    `app_name_${Math.random().toString(36).slice(2, 10)}`,
                    'Listed App Title',
                    'data:image/png;base64,ICON',
                    '',
                    `https://${Math.random().toString(36).slice(2, 10)}.example`,
                    user.id ?? null,
                ],
            );
            await server.stores.session.create(user.id, {
                kind: 'app',
                app_uid: appUid,
            });
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as unknown as Actor;
            const rows = await authService.listSessions(actor);
            const appRow = rows.find(
                (r) => (r as { kind?: string }).kind === 'app',
            ) as Record<string, unknown> | undefined;
            expect(appRow).toBeTruthy();
            expect(appRow!.app_uid).toBe(appUid);
            const app = appRow!.app as { title: string; icon: string };
            expect(app.title).toBe('Listed App Title');
            expect(app.icon).toBe('data:image/png;base64,ICON');
        });

        describe('listSessions app lookups', () => {
            const insertApp = async (userId: number, title: string) => {
                const uid = `app-${uuidv4()}`;
                await server.clients.db.write(
                    'INSERT INTO `apps` (`uid`, `name`, `title`, `icon`, `description`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?, ?, ?)',
                    [
                        uid,
                        `n-${uid}`,
                        title,
                        `data:image/png;base64,${title}`,
                        '',
                        `https://${uuidv4()}.example`,
                        userId,
                    ],
                );
                return uid;
            };

            /** A user with sessions under two live apps and one that is gone. */
            const seed = async () => {
                const user = await makeUser();
                const liveA = await insertApp(user.id, 'Alpha');
                const liveB = await insertApp(user.id, 'Beta');
                const gone = `app-${uuidv4()}`;
                for (const appUid of [liveA, liveB, gone]) {
                    await server.stores.session.create(user.id, {
                        kind: 'app',
                        app_uid: appUid,
                    });
                }
                const actor = {
                    user: { id: user.id, uuid: user.uuid },
                } as unknown as Actor;
                return { actor, liveA, liveB, gone };
            };

            const appsByUid = (rows: Array<Record<string, unknown>>) =>
                Object.fromEntries(rows.map((r) => [r.app_uid, r.app]));

            it('reads the apps in one batch and looks up only what it missed', async () => {
                const { actor, liveA, liveB, gone } = await seed();
                const getByUids = vi.spyOn(server.stores.app, 'getByUids');
                const getByUid = vi.spyOn(server.stores.app, 'getByUid');
                let rows: Array<Record<string, unknown>>;
                try {
                    rows = await authService.listSessions(actor);
                    expect(getByUids).toHaveBeenCalledTimes(1);
                    expect(getByUid.mock.calls).toEqual([[gone]]);
                } finally {
                    getByUids.mockRestore();
                    getByUid.mockRestore();
                }
                expect(appsByUid(rows)).toEqual({
                    [liveA]: expect.objectContaining({
                        uid: liveA,
                        title: 'Alpha',
                    }),
                    [liveB]: expect.objectContaining({
                        uid: liveB,
                        title: 'Beta',
                    }),
                    [gone]: null,
                });
            });

            it('lists the same apps when the batch read fails', async () => {
                const { actor } = await seed();
                const expected = await authService.listSessions(actor);
                const getByUids = vi
                    .spyOn(server.stores.app, 'getByUids')
                    .mockRejectedValue(new Error('batch failed'));
                try {
                    expect(await authService.listSessions(actor)).toEqual(
                        expected,
                    );
                } finally {
                    getByUids.mockRestore();
                }
            });
        });

        it('listSessions sorts the actor’s current session first, then by last_activity desc', async () => {
            // Manage-sessions GUI anchors "you are here" at the top of the
            // list; downstream rendering doesn't re-sort, so the backend
            // order is what users see.
            const user = await makeUser();
            const { session: olderSession } =
                await authService.createSessionToken(user, {});
            const { session: newerSession } =
                await authService.createSessionToken(user, {});
            const { session: currentSession } =
                await authService.createSessionToken(user, {});
            const olderUuid = (olderSession as { uuid: string }).uuid;
            const newerUuid = (newerSession as { uuid: string }).uuid;
            const currentUuid = (currentSession as { uuid: string }).uuid;
            // Bump `last_activity` to FUTURE values — updateActivity has
            // a `last_activity < ?` guard that skips no-op updates, so
            // any past timestamp gets silently dropped after the fresh
            // rows created above stamped `last_activity = now`.
            const future = Math.floor(Date.now() / 1000) + 60_000;
            await server.stores.session.updateActivity(olderUuid, future);
            await server.stores.session.updateActivity(
                newerUuid,
                future + 1000,
            );
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
                session: { uid: currentUuid },
            } as unknown as Actor;
            const rows = await authService.listSessions(actor);
            const ourRows = rows.filter((r) =>
                [olderUuid, newerUuid, currentUuid].includes(
                    (r as { uuid: string }).uuid,
                ),
            );
            expect(
                (ourRows[0] as { uuid: string; current: boolean }).uuid,
            ).toBe(currentUuid);
            expect((ourRows[0] as { current: boolean }).current).toBe(true);
            // Newer non-current row comes before the older one.
            const newerIdx = ourRows.findIndex(
                (r) => (r as { uuid: string }).uuid === newerUuid,
            );
            const olderIdx = ourRows.findIndex(
                (r) => (r as { uuid: string }).uuid === olderUuid,
            );
            expect(newerIdx).toBeLessThan(olderIdx);
        });
    });

    describe('authenticate (ctx threading: IP/UA roam refresh)', () => {
        // The touch path is throttled per-uuid by TOUCH_THROTTLE_MS, so a
        // fresh session won't fire updateActivity again on the next
        // authenticate() call. Backdating `last_activity` AND the
        // in-memory throttle map is the smallest surgery to make the
        // touch deterministic from the test.
        const ageSessionForTouch = async (sessionUuid: string) => {
            const ancient = Math.floor(Date.now() / 1000) - 3600;
            await server.clients.db.write(
                'UPDATE `sessions` SET `last_activity` = ? WHERE `uuid` = ?',
                [ancient, sessionUuid],
            );
            // The store's in-memory throttle is keyed on uuid — clear it
            // so the next touch isn't coalesced by the recent-create
            // entry from createSessionToken.
            const store = server.stores.session as unknown as {
                ['#lastSessionTouchMs']?: Map<string, number>;
            };
            // Private field access via the public clear path: a `clear()`
            // helper isn't exposed, so we re-construct the touch by
            // running it once with a long-ago timestamp that the SQL
            // guard accepts. Simpler: read raw row directly after
            // authenticate to confirm column was rewritten.
            // (Throttle map values live on the instance — but at module
            // boundary across `describe`s they should be empty for a
            // fresh uuid.)
            void store; // intentional no-op — kept as a docstring anchor
            await server.clients.redis.del(`sessions:v2:uuid:${sessionUuid}`);
        };

        const readRawRow = async (uuid: string) => {
            const rows = await server.clients.db.read(
                'SELECT `last_ip`, `last_user_agent` FROM `sessions` WHERE `uuid` = ? LIMIT 1',
                [uuid],
            );
            return rows[0] as
                | { last_ip: string | null; last_user_agent: string | null }
                | undefined;
        };

        it('session token: passing ctx.ip and ctx.userAgent refreshes the row', async () => {
            const user = await makeUser();
            const { token, session } = await authService.createSessionToken(
                user,
                { ip: '1.1.1.1', user_agent: 'old-ua' },
            );
            const sessionUuid = (session as { uuid: string }).uuid;
            await ageSessionForTouch(sessionUuid);

            await authService.authenticate(token, {
                ip: '9.9.9.9',
                userAgent: 'new-ua',
            });

            const row = await readRawRow(sessionUuid);
            expect(row?.last_ip).toBe('9.9.9.9');
            expect(row?.last_user_agent).toBe('new-ua');
        });

        it('touch: false authenticates without writing the session row', async () => {
            const user = await makeUser();
            const { token, session } = await authService.createSessionToken(
                user,
                { ip: '7.7.7.7', user_agent: 'kept-ua' },
            );
            const sessionUuid = (session as { uuid: string }).uuid;
            await ageSessionForTouch(sessionUuid);

            const result = await authService.authenticate(token, {
                ip: '8.8.8.8',
                userAgent: 'other-ua',
                touch: false,
            });

            expect(result.actor?.user.uuid).toBe(user.uuid);
            const row = await readRawRow(sessionUuid);
            expect(row?.last_ip).toBe('7.7.7.7');
            expect(row?.last_user_agent).toBe('kept-ua');
        });

        it('session token: omitting ctx leaves last_ip / last_user_agent unchanged', async () => {
            const user = await makeUser();
            const { token, session } = await authService.createSessionToken(
                user,
                { ip: '5.5.5.5', user_agent: 'stable-ua' },
            );
            const sessionUuid = (session as { uuid: string }).uuid;
            await ageSessionForTouch(sessionUuid);

            await authService.authenticate(token);

            const row = await readRawRow(sessionUuid);
            expect(row?.last_ip).toBe('5.5.5.5');
            expect(row?.last_user_agent).toBe('stable-ua');
        });

        it('app-under-user token: ctx refreshes the app session row', async () => {
            const user = await makeUser();
            // makeApp helper from the outer describe isn't in scope; inline a minimal app row.
            const appUid = `app-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
                [
                    appUid,
                    `n-${appUid}`,
                    `t-${appUid}`,
                    `https://${appUid}.example/`,
                    1,
                ],
            );
            const appToken = await authService.getUserAppToken(
                {
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                } as Actor,
                appUid,
            );
            const decoded = server.services.token.verify('auth', appToken) as {
                session_uid: string;
            };
            await ageSessionForTouch(decoded.session_uid);

            await authService.authenticate(appToken, {
                ip: '10.0.0.1',
                userAgent: 'app-roam-ua',
            });

            const row = await readRawRow(decoded.session_uid);
            expect(row?.last_ip).toBe('10.0.0.1');
            expect(row?.last_user_agent).toBe('app-roam-ua');
        });

        it('access-token: ctx refreshes the access-token session row', async () => {
            const user = await makeUser();
            const accessToken = await authService.createAccessToken(
                {
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                } as Actor,
                [[`user:${user.uuid}:email:read`]],
                { expiresIn: '1h' },
            );
            const decoded = server.services.token.verify(
                'auth',
                accessToken,
            ) as { session_uid: string };
            await ageSessionForTouch(decoded.session_uid);

            await authService.authenticate(accessToken, {
                ip: '203.0.113.20',
                userAgent: 'at-roam-ua',
            });

            const row = await readRawRow(decoded.session_uid);
            expect(row?.last_ip).toBe('203.0.113.20');
            expect(row?.last_user_agent).toBe('at-roam-ua');
        });
    });

    describe('setSessionLabel', () => {
        it('throws 403 when actor has no user', async () => {
            await expect(
                authService.setSessionLabel(
                    { user: undefined } as unknown as Actor,
                    uuidv4(),
                    'x',
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('throws 404 when the uuid does not exist', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            await expect(
                authService.setSessionLabel(actor, uuidv4(), 'nope'),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it('throws 404 when the uuid belongs to another user', async () => {
            const owner = await makeUser();
            const interloper = await makeUser();
            const { session } = await authService.createSessionToken(owner, {});
            const sessionUuid = (session as { uuid: string }).uuid;
            const interloperActor = {
                user: {
                    id: interloper.id,
                    uuid: interloper.uuid,
                    username: interloper.username,
                },
            } as Actor;
            await expect(
                authService.setSessionLabel(
                    interloperActor,
                    sessionUuid,
                    'pwned',
                ),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it('renames the row for the owning user', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const sessionUuid = (session as { uuid: string }).uuid;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            await authService.setSessionLabel(actor, sessionUuid, 'My Laptop');
            const rows = await server.clients.db.read(
                'SELECT `label` FROM `sessions` WHERE `uuid` = ?',
                [sessionUuid],
            );
            expect((rows[0] as { label: string }).label).toBe('My Laptop');
        });

        it('trims whitespace and caps at 64 characters', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const sessionUuid = (session as { uuid: string }).uuid;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            // Lead/trail whitespace + 80 chars of body — expect trim then 64-char cap.
            const padded = '   ' + 'a'.repeat(80) + '   ';
            await authService.setSessionLabel(actor, sessionUuid, padded);
            const rows = await server.clients.db.read(
                'SELECT `label` FROM `sessions` WHERE `uuid` = ?',
                [sessionUuid],
            );
            const stored = (rows[0] as { label: string }).label;
            expect(stored.length).toBe(64);
            expect(stored).toBe('a'.repeat(64));
        });

        it('stores null when label is empty / whitespace / explicit null', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {
                user_agent: 'unused',
            });
            const sessionUuid = (session as { uuid: string }).uuid;
            // Seed with a non-null label so we can prove a follow-up null clears it.
            await server.clients.db.write(
                'UPDATE `sessions` SET `label` = ? WHERE `uuid` = ?',
                ['initial', sessionUuid],
            );
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;

            for (const empty of ['', '   ', null]) {
                await authService.setSessionLabel(
                    actor,
                    sessionUuid,
                    empty as string | null,
                );
                const rows = await server.clients.db.read(
                    'SELECT `label` FROM `sessions` WHERE `uuid` = ?',
                    [sessionUuid],
                );
                expect((rows[0] as { label: string | null }).label).toBeNull();
                // Re-seed for the next iteration.
                await server.clients.db.write(
                    'UPDATE `sessions` SET `label` = ? WHERE `uuid` = ?',
                    ['initial', sessionUuid],
                );
            }
        });
    });

    describe('createWorkerSessionToken / createWorkerAppToken', () => {
        // The test config's `jwt_secret_v2` is the source of truth for
        // verifying claims; go through TokenService to mirror how
        // production decodes the same tokens.
        const decodeAuth = (token: string): Record<string, unknown> => {
            return server.services.token.verify('auth', token) as Record<
                string,
                unknown
            >;
        };

        const readMeta = (row: Record<string, unknown>) =>
            (typeof row.meta === 'string'
                ? (JSON.parse(row.meta as string) as Record<string, unknown>)
                : (row.meta as Record<string, unknown>)) ?? {};

        it('createWorkerSessionToken mints a kind="worker" row tagged meta.worker_name with the WORKER_WINDOW_SECONDS expiry', async () => {
            const user = await makeUser();
            const before = Math.floor(Date.now() / 1000);
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const { session, token, gui_token } =
                await authService.createWorkerSessionToken(
                    makeActor({ user }),
                    user,
                    workerName,
                    { user_agent: 'worker-agent' },
                );

            const row = (await server.stores.session.getByUuid(
                (session as { uuid: string }).uuid,
            )) as Record<string, unknown>;
            expect(row.kind).toBe('worker');
            expect(row.app_uid).toBeNull();
            // expires_at lands in the ~99-year window — assert lower
            // bound only so the test isn't fragile to small drift or a
            // future constant adjustment.
            expect(row.expires_at as number).toBeGreaterThanOrEqual(
                before + 50 * 365 * 24 * 60 * 60,
            );
            const meta = readMeta(row);
            expect(meta.worker).toBe(true);
            expect(meta.worker_name).toBe(workerName);

            // Both JWTs carry the worker + worker_name claims so
            // downstream code can distinguish without a DB hit.
            expect(decodeAuth(token).worker).toBe(true);
            expect(decodeAuth(token).worker_name).toBe(workerName);
            expect(decodeAuth(gui_token).worker).toBe(true);
            expect(decodeAuth(gui_token).worker_name).toBe(workerName);
        });

        it('createWorkerSessionToken refuses every delegated credential', async () => {
            // The token it mints is `type: 'session'` with no app, so it walks
            // past the gates that keep apps and tokens out of account
            // management — including the one refusing an access token the
            // right to mint another.
            const user = await makeUser();
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const delegated: Actor[] = [
                makeActor({ user, app: { uid: 'app-caller' } }),
                makeActor({
                    user,
                    accessToken: {
                        uid: 'tok-scoped',
                        issuer: makeActor({ user }),
                        authorized: null,
                        fullAccess: false,
                    },
                }),
                makeActor({
                    user,
                    accessToken: {
                        uid: 'tok-pat',
                        issuer: makeActor({ user }),
                        authorized: null,
                        fullAccess: true,
                    },
                }),
            ];

            for (const actor of delegated) {
                await expect(
                    authService.createWorkerSessionToken(
                        actor,
                        user,
                        workerName,
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
            }
        });

        it('createWorkerSessionToken is idempotent on (user, worker_name) — redeploys reuse the row', async () => {
            const user = await makeUser();
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const a = await authService.createWorkerSessionToken(
                makeActor({ user }),
                user,
                workerName,
            );
            const b = await authService.createWorkerSessionToken(
                makeActor({ user }),
                user,
                workerName,
            );
            expect((a.session as { uuid: string }).uuid).toBe(
                (b.session as { uuid: string }).uuid,
            );
        });

        it('createWorkerSessionToken with different worker_names mints distinct rows for the same user', async () => {
            const user = await makeUser();
            const a = await authService.createWorkerSessionToken(
                makeActor({ user }),
                user,
                `wk-${Math.random().toString(36).slice(2, 8)}-a`,
            );
            const b = await authService.createWorkerSessionToken(
                makeActor({ user }),
                user,
                `wk-${Math.random().toString(36).slice(2, 8)}-b`,
            );
            expect((a.session as { uuid: string }).uuid).not.toBe(
                (b.session as { uuid: string }).uuid,
            );
        });

        it('createWorkerSessionToken rejects an empty workerName (400)', async () => {
            const user = await makeUser();
            await expect(
                authService.createWorkerSessionToken(
                    makeActor({ user }),
                    user,
                    '',
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('createWorkerAppToken mints a kind="worker" row with worker_name + WORKER_WINDOW_SECONDS expiry', async () => {
            const user = await makeUser();
            const appUid = `app-${uuidv4()}`;
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const before = Math.floor(Date.now() / 1000);
            const token = await authService.createWorkerAppToken(
                actor,
                appUid,
                workerName,
            );

            const decoded = decodeAuth(token);
            expect(decoded.type).toBe('app-under-user');
            expect(decoded.worker).toBe(true);
            expect(decoded.worker_name).toBe(workerName);
            expect(decoded.app_uid).toBe(appUid);
            expect(decoded.user_uid).toBe(user.uuid);

            const row = (await server.stores.session.getByUuid(
                decoded.session_uid as string,
            )) as Record<string, unknown>;
            expect(row.kind).toBe('worker');
            expect(row.app_uid).toBe(appUid);
            expect(row.expires_at as number).toBeGreaterThanOrEqual(
                before + 50 * 365 * 24 * 60 * 60,
            );
            const meta = readMeta(row);
            expect(meta.worker).toBe(true);
            expect(meta.worker_name).toBe(workerName);
        });

        it('createWorkerAppToken is idempotent on (user, app, worker_name)', async () => {
            const user = await makeUser();
            const appUid = `app-${uuidv4()}`;
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const a = await authService.createWorkerAppToken(
                actor,
                appUid,
                workerName,
            );
            const b = await authService.createWorkerAppToken(
                actor,
                appUid,
                workerName,
            );
            expect((decodeAuth(a) as { session_uid: string }).session_uid).toBe(
                (decodeAuth(b) as { session_uid: string }).session_uid,
            );
        });

        it('createWorkerAppToken coexists with an interactive app session for the same (user, app)', async () => {
            // The point of `kind="worker"` is precisely to avoid the
            // `idx_sessions_user_app_active` collision that bit us
            // pre-schema-carve-out. Verify: getUserAppToken creates the
            // interactive `kind="app"` row, then createWorkerAppToken
            // for the SAME (user, app) succeeds and yields a distinct
            // row with kind="worker".
            const user = await makeUser();
            const appUid = `app-${uuidv4()}`;
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const interactiveJwt = await authService.getUserAppToken(
                actor,
                appUid,
            );
            const interactiveDecoded = decodeAuth(interactiveJwt);
            const interactiveSessionUid =
                interactiveDecoded.session_uid as string;

            const workerJwt = await authService.createWorkerAppToken(
                actor,
                appUid,
                workerName,
            );
            const workerDecoded = decodeAuth(workerJwt);
            const workerSessionUid = workerDecoded.session_uid as string;

            expect(workerSessionUid).not.toBe(interactiveSessionUid);

            const interactiveRow = (await server.stores.session.getByUuid(
                interactiveSessionUid,
            )) as Record<string, unknown>;
            const workerRow = (await server.stores.session.getByUuid(
                workerSessionUid,
            )) as Record<string, unknown>;
            expect(interactiveRow.kind).toBe('app');
            expect(workerRow.kind).toBe('worker');
            expect(workerRow.app_uid).toBe(appUid);
        });

        it('createWorkerAppToken with different worker_names under the same (user, app) mints distinct rows', async () => {
            const user = await makeUser();
            const appUid = `app-${uuidv4()}`;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const a = await authService.createWorkerAppToken(
                actor,
                appUid,
                `wk-${Math.random().toString(36).slice(2, 8)}-a`,
            );
            const b = await authService.createWorkerAppToken(
                actor,
                appUid,
                `wk-${Math.random().toString(36).slice(2, 8)}-b`,
            );
            expect(
                (decodeAuth(a) as { session_uid: string }).session_uid,
            ).not.toBe((decodeAuth(b) as { session_uid: string }).session_uid);
        });

        it('createWorkerAppToken refuses an actor with no user (403)', async () => {
            await expect(
                authService.createWorkerAppToken(
                    { user: undefined } as unknown as Actor,
                    'app-x',
                    'wk-x',
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('createWorkerAppToken refuses an actor running behind a handler (403)', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
                handlerDepth: 1,
            } as Actor;
            await expect(
                authService.createWorkerAppToken(
                    actor,
                    `app-${uuidv4()}`,
                    'wk-handler',
                ),
            ).rejects.toMatchObject({
                statusCode: 403,
                legacyCode: 'events_handler_worker_forbidden',
            });
        });

        it('createWorkerAppToken still mints for a plain actor passing handlerDepth via options', async () => {
            // The events-delivery mint path (`resolveGrantActor`): the actor
            // itself carries no handlerDepth, only the options do.
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const token = await authService.createWorkerAppToken(
                actor,
                `app-${uuidv4()}`,
                'wk-delivery',
                { handlerDepth: 2 },
            );
            expect(decodeAuth(token).handler_depth).toBe(2);
        });

        it('createWorkerAppToken rejects an empty workerName (400)', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            await expect(
                authService.createWorkerAppToken(actor, `app-${uuidv4()}`, ''),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('createWorkerAppToken refuses an app actor targeting a different app (403)', async () => {
            const user = await makeUser();
            const actor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
                app: { uid: `app-${uuidv4()}` },
            });
            await expect(
                authService.createWorkerAppToken(
                    actor,
                    `app-${uuidv4()}`,
                    'wk-x',
                ),
            ).rejects.toMatchObject({
                statusCode: 403,
                legacyCode: 'forbidden',
            });
        });

        // An app may delegate a worker token to an app it created, which is
        // what gives each generated project its own namespace. Everything
        // else stays as strict as interactive delegation.
        describe('delegation to a created app', () => {
            const makeApp = async (
                label: string,
                ownerUserId: number,
                appOwner?: number,
            ) => {
                const name = `${label}-${Math.random().toString(36).slice(2, 8)}`;
                return await server.stores.app.create(
                    {
                        name,
                        title: name,
                        index_url: `https://${name}.example.com/`,
                    },
                    { ownerUserId, appOwner },
                );
            };

            const appActorFor = (
                user: { id: number; uuid: string; username: string },
                app: { uid: string; id: number },
            ) =>
                makeActor({
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                    app: { uid: app.uid, id: app.id },
                });

            it('mints a token scoped to an app the caller created', async () => {
                const user = await makeUser();
                const builder = await makeApp('builder', user.id);
                const generated = await makeApp(
                    'generated',
                    user.id,
                    builder.id,
                );

                const token = await authService.createWorkerAppToken(
                    appActorFor(user, builder),
                    generated.uid,
                    'wk-generated',
                );

                // The whole point: the worker authenticates as the generated
                // app, not as the builder that deployed it.
                const decoded = decodeAuth(token);
                expect(decoded.app_uid).toBe(generated.uid);
                expect(decoded.user_uid).toBe(user.uuid);
                expect(decoded.worker).toBe(true);
            });

            it('refuses an app the caller did not create (403)', async () => {
                const user = await makeUser();
                const builder = await makeApp('builder', user.id);
                const unrelated = await makeApp('unrelated', user.id);

                await expect(
                    authService.createWorkerAppToken(
                        appActorFor(user, builder),
                        unrelated.uid,
                        'wk-unrelated',
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
            });

            it('refuses a created app owned by a different user (403)', async () => {
                const user = await makeUser();
                const stranger = await makeUser();
                const builder = await makeApp('builder', user.id);
                const strangersApp = await makeApp(
                    'strangers',
                    stranger.id,
                    builder.id,
                );

                await expect(
                    authService.createWorkerAppToken(
                        appActorFor(user, builder),
                        strangersApp.uid,
                        'wk-stranger',
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
            });

            const tokenActorFor = (
                user: { id: number; uuid: string; username: string },
                fullAccess: boolean,
            ) =>
                ({
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                    accessToken: {
                        uid: uuidv4(),
                        issuer: { user },
                        fullAccess,
                    },
                }) as unknown as Actor;

            // The credential AuthMe hands the MCP connector and the CLI. Its
            // reach is the user's own, and `puter.workers.create` binds every
            // deploy to a `sandbox-<name>` app it creates under that user.
            it('mints a token for a full-access token actor on its own app', async () => {
                const user = await makeUser();
                const target = await makeApp('target', user.id);

                const token = await authService.createWorkerAppToken(
                    tokenActorFor(user, true),
                    target.uid,
                    'wk-token',
                );

                const decoded = decodeAuth(token);
                expect(decoded.app_uid).toBe(target.uid);
                expect(decoded.user_uid).toBe(user.uuid);
                expect(decoded.worker).toBe(true);
            });

            it('refuses a full-access token actor on another user’s app (403)', async () => {
                const user = await makeUser();
                const stranger = await makeUser();
                const strangersApp = await makeApp('strangers', stranger.id);

                await expect(
                    authService.createWorkerAppToken(
                        tokenActorFor(user, true),
                        strangersApp.uid,
                        'wk-stranger-token',
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
            });

            it('refuses a full-access token actor naming an unknown app (403)', async () => {
                const user = await makeUser();

                await expect(
                    authService.createWorkerAppToken(
                        tokenActorFor(user, true),
                        `app-${uuidv4()}`,
                        'wk-unknown-token',
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
            });

            it('still refuses a scoped access-token actor (403)', async () => {
                const user = await makeUser();
                const target = await makeApp('target', user.id);

                await expect(
                    authService.createWorkerAppToken(
                        tokenActorFor(user, false),
                        target.uid,
                        'wk-scoped-token',
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
            });

            it('leaves interactive app-token delegation strict', async () => {
                const user = await makeUser();
                const builder = await makeApp('builder', user.id);
                const generated = await makeApp(
                    'generated',
                    user.id,
                    builder.id,
                );

                // getUserAppToken mints a credential that acts as the app in
                // full; the created-app allowance is deliberately not extended
                // to it.
                await expect(
                    authService.getUserAppToken(
                        appActorFor(user, builder),
                        generated.uid,
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
            });
        });

        // ── Revocation flow ────────────────────────────────────────

        it('revokeSession on a worker session — authenticate returns reauth.session_revoked', async () => {
            const user = await makeUser();
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const { token, session } =
                await authService.createWorkerSessionToken(
                    makeActor({ user }),
                    user,
                    workerName,
                );
            const sessionUuid = (session as { uuid: string }).uuid;

            await authService.revokeSession(sessionUuid);

            const result = await authService.authenticate(token);
            expect(result.actor).toBeUndefined();
            // No `auth_id`: a worker credential isn't a browser session,
            // even though it rides the session/gui token type.
            expect(result.reauth).toEqual({ reason: 'session_revoked' });
        });

        it('createWorkerSessionToken after revoke mints a new session uuid (composite cache invalidates)', async () => {
            // Pre-fix, the worker composite cache could short-circuit
            // back to the revoked row. Verify cache invalidation runs on
            // revoke so the re-create produces a fresh row.
            const user = await makeUser();
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const { uuid: workerUid } = await server.stores.subdomain.create({
                userId: user.id,
                subdomain: `${WORKER_SUBDOMAIN_PREFIX}${workerName}`,
            });
            const first = await authService.createWorkerSessionToken(
                makeActor({ user }),
                user,
                workerName,
                {},
                { workerUid },
            );
            const firstUuid = (first.session as { uuid: string }).uuid;
            await authService.revokeSession(firstUuid);

            const second = await authService.createWorkerSessionToken(
                makeActor({ user }),
                user,
                workerName,
                {},
                { workerUid },
            );
            const secondUuid = (second.session as { uuid: string }).uuid;
            expect(secondUuid).not.toBe(firstUuid);

            // The new JWT authenticates; the old one does not.
            const oldResult = await authService.authenticate(first.token);
            const newResult = await authService.authenticate(second.token);
            expect(oldResult.actor).toBeUndefined();
            expect(newResult.actor?.user.uuid).toBe(user.uuid);
        });

        it('createWorkerAppToken after revoke mints a new session uuid', async () => {
            const user = await makeUser();
            const appUid = `app-${uuidv4()}`;
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const firstJwt = await authService.createWorkerAppToken(
                actor,
                appUid,
                workerName,
            );
            const firstDecoded = server.services.token.verify(
                'auth',
                firstJwt,
            ) as { session_uid: string };
            await authService.revokeSession(firstDecoded.session_uid);

            const secondJwt = await authService.createWorkerAppToken(
                actor,
                appUid,
                workerName,
            );
            const secondDecoded = server.services.token.verify(
                'auth',
                secondJwt,
            ) as { session_uid: string };
            expect(secondDecoded.session_uid).not.toBe(
                firstDecoded.session_uid,
            );
        });

        it('removeSessionByToken on a worker token soft-revokes the row', async () => {
            // The logout / signout path lands here. Worker JWTs carry
            // type='session' so the same code path applies; verify it
            // flips revoked_at and authenticate stops resolving the actor.
            const user = await makeUser();
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const { token, session } =
                await authService.createWorkerSessionToken(
                    makeActor({ user }),
                    user,
                    workerName,
                );
            const sessionUuid = (session as { uuid: string }).uuid;

            await authService.removeSessionByToken(token);

            const result = await authService.authenticate(token);
            expect(result.actor).toBeUndefined();
            expect(result.reauth?.reason).toBe('session_revoked');

            // Row still present, just soft-revoked.
            const rows = (await server.clients.db.read(
                'SELECT `revoked_at` FROM `sessions` WHERE `uuid` = ? LIMIT 1',
                [sessionUuid],
            )) as Array<{ revoked_at: number | null }>;
            expect(rows[0]?.revoked_at).not.toBeNull();
        });
    });

    describe('a worker token lives only as long as its worker', () => {
        const deployRow = async (
            userId: number,
            workerName: string,
            appOwner?: number,
        ) =>
            await server.stores.subdomain.create({
                userId,
                subdomain: `${WORKER_SUBDOMAIN_PREFIX}${workerName}`,
                appOwner: appOwner ?? null,
            });
        const newName = () => `wk-${Math.random().toString(36).slice(2, 8)}`;

        it('resolves while the worker row exists and is invalid once it is deleted', async () => {
            const user = await makeUser();
            const workerName = newName();
            const row = await deployRow(user.id, workerName);
            const { token, gui_token } =
                await authService.createWorkerSessionToken(
                    makeActor({ user }),
                    user,
                    workerName,
                    {},
                    { workerUid: row.uuid },
                );
            expect((await authService.authenticate(token)).actor).toBeTruthy();

            // Straight through the store: no hook revokes the session.
            await server.stores.subdomain.deleteByUuid(row.uuid);

            expect(await authService.authenticate(token)).toEqual({
                invalid: true,
            });
            expect(await authService.authenticate(gui_token)).toEqual({
                invalid: true,
            });
        });

        it('does not come back when the same name is deployed again', async () => {
            const user = await makeUser();
            const workerName = newName();
            const first = await deployRow(user.id, workerName);
            const { token } = await authService.createWorkerSessionToken(
                makeActor({ user }),
                user,
                workerName,
                {},
                { workerUid: first.uuid },
            );
            await server.stores.subdomain.deleteByUuid(first.uuid);
            await deployRow(user.id, workerName);

            expect(await authService.authenticate(token)).toEqual({
                invalid: true,
            });
        });

        it('applies to app-scoped worker tokens', async () => {
            const user = await makeUser();
            const app = await server.stores.app.create(
                {
                    name: `wk-app-${uuidv4()}`,
                    title: 'Worker app',
                    index_url: `https://${uuidv4()}.example.com/`,
                },
                { ownerUserId: user.id },
            );
            const workerName = newName();
            const row = await deployRow(user.id, workerName, app.id);
            const token = await authService.createWorkerAppToken(
                makeActor({ user }),
                app.uid,
                workerName,
                { workerUid: row.uuid },
            );
            expect(
                (await authService.authenticate(token)).actor?.app?.uid,
            ).toBe(app.uid);

            await server.stores.subdomain.deleteByUuid(row.uuid);

            expect(await authService.authenticate(token)).toEqual({
                invalid: true,
            });
        });

        it('holds a token minted without a worker uid to the name and owner', async () => {
            const user = await makeUser();
            const other = await makeUser();
            const workerName = newName();
            const { token } = await authService.createWorkerSessionToken(
                makeActor({ user }),
                user,
                workerName,
            );
            // No row at all.
            expect(await authService.authenticate(token)).toEqual({
                invalid: true,
            });

            // Someone else's worker under that name.
            const foreign = await deployRow(other.id, workerName);
            expect(await authService.authenticate(token)).toEqual({
                invalid: true,
            });
            await server.stores.subdomain.deleteByUuid(foreign.uuid);

            await deployRow(user.id, workerName);
            expect((await authService.authenticate(token)).actor).toBeTruthy();
        });

        describe('bound to the site that deployed it', () => {
            const makeSite = async (
                userId: number,
                subdomain = `site-${uuidv4()}`,
            ) => await server.stores.subdomain.create({ userId, subdomain });
            const mint = async (
                user: Awaited<ReturnType<typeof makeUser>>,
                site: { uuid?: string; subdomain?: string },
            ) =>
                (
                    await authService.createWorkerSessionToken(
                        makeActor({ user }),
                        user,
                        'd'.repeat(48),
                        {},
                        {
                            workerSiteUid: site.uuid,
                            workerSite: site.subdomain,
                        },
                    )
                ).token;

            it('authenticates from the subdomain cache, never the primary', async () => {
                const user = await makeUser();
                const site = await makeSite(user.id);
                const token = await mint(user, site);
                expect(
                    (await authService.authenticate(token)).actor?.user?.id,
                ).toBe(user.id);

                const pread = vi.spyOn(server.clients.db, 'pread');
                const byUuid = vi.spyOn(server.stores.subdomain, 'getByUuid');
                try {
                    expect(
                        (await authService.authenticate(token)).actor?.user?.id,
                    ).toBe(user.id);
                    expect(
                        pread.mock.calls.filter(([sql]) =>
                            String(sql).includes('subdomains'),
                        ),
                    ).toEqual([]);
                    expect(byUuid).not.toHaveBeenCalled();
                } finally {
                    pread.mockRestore();
                    byUuid.mockRestore();
                }
            });

            it('dies with the site and stays dead when the name is re-created', async () => {
                const user = await makeUser();
                const other = await makeUser();
                const site = await makeSite(user.id);
                const token = await mint(user, site);
                await server.stores.subdomain.deleteByUuid(String(site.uuid));
                expect(await authService.authenticate(token)).toEqual({
                    invalid: true,
                });

                const again = await makeSite(user.id, site.subdomain);
                expect(await authService.authenticate(token)).toEqual({
                    invalid: true,
                });
                await server.stores.subdomain.deleteByUuid(String(again.uuid));

                await makeSite(other.id, site.subdomain);
                expect(await authService.authenticate(token)).toEqual({
                    invalid: true,
                });
            });

            it("refuses another user's site, a worker row, a mismatched name, or no name", async () => {
                const user = await makeUser();
                const other = await makeUser();
                const own = await makeSite(user.id);
                const foreign = await makeSite(other.id);
                const workerRow = await deployRow(user.id, newName());
                for (const site of [
                    foreign,
                    workerRow,
                    { uuid: own.uuid, subdomain: foreign.subdomain },
                    { uuid: own.uuid },
                ]) {
                    expect(
                        await authService.authenticate(await mint(user, site)),
                    ).toEqual({
                        invalid: true,
                    });
                }
            });
        });

        it('leaves events handler sessions alone; they have no worker row', async () => {
            const user = await makeUser();
            const app = await server.stores.app.create(
                {
                    name: `ev-app-${uuidv4()}`,
                    title: 'Events app',
                    index_url: `https://${uuidv4()}.example.com/`,
                },
                { ownerUserId: user.id },
            );
            const token = await authService.createWorkerAppToken(
                makeActor({ user }),
                app.uid,
                EVENTS_WORKER_SESSION_NAME,
            );
            expect((await authService.authenticate(token)).actor).toBeTruthy();
        });

        it('records no activity for an events handler`s calls', async () => {
            const user = await makeUser();
            const app = await server.stores.app.create(
                {
                    name: `ev-app-${uuidv4()}`,
                    title: 'Events app',
                    index_url: `https://${uuidv4()}.example.com/`,
                },
                { ownerUserId: user.id },
            );
            const handler = await authService.createWorkerAppToken(
                makeActor({ user }),
                app.uid,
                EVENTS_WORKER_SESSION_NAME,
                { handlerDepth: 1, expiresInSeconds: 900 },
            );
            const interactive = await authService.getUserAppToken(
                makeActor({ user }),
                app.uid,
            );

            const touch = vi.spyOn(server.stores.session, 'touch');
            try {
                const ctx = { ip: '9.9.9.9', userAgent: 'worker-runtime' };
                expect(
                    (await authService.authenticate(handler, ctx)).actor,
                ).toBeTruthy();
                expect(touch).not.toHaveBeenCalled();

                // The same app in a tab is the user being active.
                expect(
                    (await authService.authenticate(interactive, ctx)).actor,
                ).toBeTruthy();
                expect(touch).toHaveBeenCalledTimes(1);
            } finally {
                touch.mockRestore();
            }
        });
    });

    describe('deleting worker sessions', () => {
        it("keeps another owner's session when a script name is shared", async () => {
            const first = await makeUser();
            const second = await makeUser();
            const workerName = `shared-${uuidv4().slice(0, 8)}`;
            const firstSite = await server.stores.subdomain.create({
                userId: first.id,
                subdomain: `site-${uuidv4()}`,
            });
            const secondSite = await server.stores.subdomain.create({
                userId: second.id,
                subdomain: `site-${uuidv4()}`,
            });
            const one = await authService.createWorkerSessionToken(
                makeActor({ user: first }),
                first,
                workerName,
                {},
                {
                    workerSiteUid: firstSite.uuid,
                    workerSite: firstSite.subdomain,
                },
            );
            const two = await authService.createWorkerSessionToken(
                makeActor({ user: second }),
                second,
                workerName,
                {},
                {
                    workerSiteUid: secondSite.uuid,
                    workerSite: secondSite.subdomain,
                },
            );
            expect(
                (await authService.authenticate(two.token)).actor?.user?.id,
            ).toBe(second.id);
            await authService.deleteWorkerSessionsByName(workerName, first.id);
            expect(await authService.authenticate(one.token)).toEqual({
                invalid: true,
            });
            expect(
                (await authService.authenticate(two.token)).actor?.user?.id,
            ).toBe(second.id);
            const wrongSite = await authService.createWorkerSessionToken(
                makeActor({ user: first }),
                first,
                workerName,
                {},
                {
                    workerSiteUid: secondSite.uuid,
                    workerSite: secondSite.subdomain,
                },
            );
            expect(await authService.authenticate(wrongSite.token)).toEqual({
                invalid: true,
            });
        });

        it('deleteWorkerSessionsByName ends the token and drops a derived token`s grants', async () => {
            const user = await makeUser();
            const workerName = `wk-${Math.random().toString(36).slice(2, 8)}`;
            const row = await server.stores.subdomain.create({
                userId: user.id,
                subdomain: `${WORKER_SUBDOMAIN_PREFIX}${workerName}`,
            });
            const { session, token } =
                await authService.createWorkerSessionToken(
                    makeActor({ user }),
                    user,
                    workerName,
                    {},
                    { workerUid: row.uuid },
                );
            const sessionUuid = (session as { uuid: string }).uuid;
            const childUid = uuidv4();
            await server.stores.session.create(user.id, {
                kind: 'access_token',
                parent_session_id: sessionUuid,
                access_token_uid: childUid,
            });
            await server.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `authorizer_user_id`, `permission`) VALUES (?, ?, ?)',
                [childUid, user.id, 'fs:x:read'],
            );

            await authService.deleteWorkerSessionsByName(workerName, user.id);

            // The worker row is still there: only the session went.
            expect(await authService.authenticate(token)).toEqual({
                invalid: true,
            });
            const grants = await server.clients.db.read(
                'SELECT * FROM `access_token_permissions` WHERE `token_uid` = ?',
                [childUid],
            );
            expect(grants).toHaveLength(0);
        });
    });

    describe('appUidFromOrigin', () => {
        it('throws 400 for an unparseable origin string', async () => {
            await expect(
                authService.appUidFromOrigin('not-a-url'),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        // What a browser sends for a sandboxed iframe and a `file://` page.
        it.each(['null', 'file://'])(
            'throws 400 for the opaque origin %s without logging an error',
            async (origin) => {
                const spy = vi
                    .spyOn(console, 'error')
                    .mockImplementation(() => {});
                try {
                    await expect(
                        authService.appUidFromOrigin(origin),
                    ).rejects.toMatchObject({ statusCode: 400 });
                    expect(spy).not.toHaveBeenCalled();
                } finally {
                    spy.mockRestore();
                }
            },
        );

        it('returns a deterministic app-<uuid> for arbitrary origins', async () => {
            const origin = `https://stable-${uuidv4()}.example.com`;
            const a = await authService.appUidFromOrigin(origin);
            const b = await authService.appUidFromOrigin(origin);
            expect(a).toBe(b);
            expect(a).toMatch(/^app-/);
        });

        it('resolves every hosting variant of a subdomain to the same uid', async () => {
            const sub = `canon-${Math.random().toString(36).slice(2, 10)}`;
            const uids = await Promise.all([
                authService.appUidFromOrigin(
                    `https://${sub}.site.puter.localhost`,
                ),
                authService.appUidFromOrigin(
                    `https://${sub}.host.puter.localhost`,
                ),
                authService.appUidFromOrigin(
                    `http://${sub}.app.puter.localhost`,
                ),
                authService.appUidFromOrigin(
                    `https://${sub}.dev.puter.localhost`,
                ),
            ]);
            expect(new Set(uids).size).toBe(1);
        });

        it('prefers the private app row over an older public stub across hosting variants', async () => {
            const user = await makeUser();
            const sub = `pref-${Math.random().toString(36).slice(2, 10)}`;
            await server.stores.app.createFromOrigin(
                `app-${uuidv4()}`,
                `https://${sub}.host.puter.localhost`,
                { ownerUserId: user.id },
            );
            const realUid = `app-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`, `is_private`) VALUES (?, ?, ?, ?, ?, ?)',
                [
                    realUid,
                    `real-${sub}`,
                    'Real app',
                    `https://${sub}.app.puter.localhost`,
                    user.id,
                    1,
                ],
            );
            await expect(
                authService.appUidFromOrigin(
                    `https://${sub}.host.puter.localhost`,
                ),
            ).resolves.toBe(realUid);
        });

        it('matches an external app on its own port and never downgrades to http', async () => {
            const user = await makeUser();
            const insertApp = async (index_url: string) => {
                const uid = `app-${uuidv4()}`;
                await server.clients.db.write(
                    'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
                    [uid, `ext-${uuidv4()}`, 'External', index_url, user.id],
                );
                return uid;
            };
            const host = `ext-${uuidv4()}.example.com`;
            const httpsUid = await insertApp(`https://${host}/`);

            expect(await authService.appUidFromOrigin(`https://${host}`)).toBe(
                httpsUid,
            );
            for (const origin of [`https://${host}:8443`, `http://${host}`]) {
                expect(await authService.appUidFromOrigin(origin)).not.toBe(
                    httpsUid,
                );
            }

            const legacyHost = `ext-${uuidv4()}.example.com`;
            const httpUid = await insertApp(`http://${legacyHost}/`);
            expect(
                await authService.appUidFromOrigin(`https://${legacyHost}`),
            ).toBe(httpUid);
        });

        it.each([
            'javascript:alert(document.domain)',
            'data:text/html,<script>alert(1)</script>',
            'file:///etc/passwd',
            'vbscript:msgbox(1)',
        ])(
            'throws 400 for unsafe non-web/non-extension scheme %s',
            async (origin) => {
                // These parse fine via `new URL()` but must never become a
                // bootstrap app `index_url` — that would be a stored XSS /
                // code-execution vector when launched as `iframe.src`.
                await expect(
                    authService.appUidFromOrigin(origin),
                ).rejects.toMatchObject({ statusCode: 400 });
            },
        );

        // Mirrors APP_ORIGIN_UUID_NAMESPACE in AuthService: changing it
        // changes every origin-derived app uid in the fleet.
        const APP_ORIGIN_UUID_NAMESPACE =
            '33de3768-8ee0-43e9-9e73-db192b97a5d8';
        // Unique per run — a real `apps` row carrying the same origin as its
        // `index_url` resolves ahead of the uuidv5 fallback.
        const extensionId = uuidv4();

        it.each([
            `chrome-extension://${extensionId}`,
            `moz-extension://${extensionId}`,
            `safari-extension://${extensionId}`,
            `safari-web-extension://${extensionId}`,
        ])('derives the app uid for extension origin %s', async (origin) => {
            const uid = await authService.appUidFromOrigin(origin);
            expect(uid).toBe(
                `app-${uuidv5(origin, APP_ORIGIN_UUID_NAMESPACE)}`,
            );
            expect(await authService.appUidFromOrigin(origin)).toBe(uid);
        });

        it('gives two extensions two different app uids', async () => {
            const a = await authService.appUidFromOrigin(
                `chrome-extension://${uuidv4()}`,
            );
            const b = await authService.appUidFromOrigin(
                `chrome-extension://${uuidv4()}`,
            );
            expect(a).not.toBe(b);
        });

        it('resolves an extension id case-insensitively', async () => {
            // `new URL()` lowercases http(s) hosts but leaves opaque ones
            // alone, so without normalization one extension would get two
            // uids, two AppData trees and two permission sets.
            const id = uuidv4();
            expect(
                await authService.appUidFromOrigin(
                    `chrome-extension://${id.toUpperCase()}`,
                ),
            ).toBe(
                await authService.appUidFromOrigin(`chrome-extension://${id}`),
            );
        });

        it.each([
            // Extension schemes are not "special", so `new URL()` accepts them
            // with no authority — which would slip past every host-based guard.
            'chrome-extension:',
            'moz-extension:',
            // Near-misses: no browser emits any of these.
            'extension://my-extension-id',
            'web-extension://my-extension-id',
            'ms-browser-extension://my-extension-id',
            'chrome-extensions://my-extension-id',
        ])(
            'throws 400 for host-less or non-browser scheme %s',
            async (origin) => {
                await expect(
                    authService.appUidFromOrigin(origin),
                ).rejects.toMatchObject({ statusCode: 400 });
            },
        );

        describe('after the origin-derived app is repointed', () => {
            // The row get-user-app-token bootstraps on an origin's first visit.
            const bootstrap = async (origin: string) =>
                server.stores.app.createFromOrigin(
                    await authService.appUidFromOrigin(origin),
                    authService.canonicalizeOrigin(origin),
                );

            it('gives the old origin a new uid and leaves the app with the new one', async () => {
                const origin = `https://moved-${uuidv4()}.example.com`;
                const app = await bootstrap(origin);
                const newHome = `https://new-home-${uuidv4()}.example.com`;
                await server.stores.app.update(app.id, { index_url: newHome });

                const next = await authService.appUidFromOrigin(origin);
                expect(next).not.toBe(app.uid);
                expect(await authService.appUidFromOrigin(origin)).toBe(next);
                expect(await authService.appUidFromOrigin(newHome)).toBe(
                    app.uid,
                );
            });

            it('moves on again when the successor is repointed too', async () => {
                const origin = `https://moved-twice-${uuidv4()}.example.com`;
                const first = await bootstrap(origin);
                await server.stores.app.update(first.id, {
                    index_url: `https://a-${uuidv4()}.example.com`,
                });
                const second = await bootstrap(origin);
                expect(second.uid).not.toBe(first.uid);
                await server.stores.app.update(second.id, {
                    index_url: `https://b-${uuidv4()}.example.com`,
                });

                const third = await authService.appUidFromOrigin(origin);
                expect([first.uid, second.uid]).not.toContain(third);
            });

            it('keeps the uid while the app is still served from its origin', async () => {
                // A path, on another hosting variant: misses the canonical
                // index_url lookup but is still the same origin.
                const sub = `kept-${Math.random().toString(36).slice(2, 10)}`;
                const app = await bootstrap(
                    `https://${sub}.site.puter.localhost`,
                );
                await server.stores.app.update(app.id, {
                    index_url: `https://${sub}.app.puter.localhost/v2/index.html`,
                });

                expect(
                    await authService.appUidFromOrigin(
                        `https://${sub}.site.puter.localhost`,
                    ),
                ).toBe(app.uid);
            });
        });

        describe("when the app's site is registered to another user", () => {
            it('gives the new site its own uid and restores the app once its owner holds the site again', async () => {
                const owner = await makeUser();
                const other = await makeUser();
                const sub = `freed-${Math.random().toString(36).slice(2, 10)}`;
                const origin = `https://${sub}.site.puter.localhost`;
                const ownSite = await server.stores.subdomain.create({
                    userId: owner.id,
                    subdomain: sub,
                });
                const app = await server.stores.app.createFromOrigin(
                    await authService.appUidFromOrigin(origin),
                    authService.canonicalizeOrigin(origin),
                    { ownerUserId: owner.id },
                );
                // A path misses the canonical lookup, so only the derived
                // uid ties this origin to the app.
                await server.stores.app.update(app.id, {
                    index_url: `${origin}/play/`,
                });
                expect(await authService.appUidFromOrigin(origin)).toBe(
                    app.uid,
                );

                await server.stores.subdomain.deleteByUuid(ownSite.uuid);
                expect(await authService.appUidFromOrigin(origin)).toBe(
                    app.uid,
                );

                const otherSite = await server.stores.subdomain.create({
                    userId: other.id,
                    subdomain: sub,
                });
                const next = await authService.appUidFromOrigin(origin);
                expect(next).not.toBe(app.uid);
                expect(
                    (await authService.appUidsFromOrigins([origin])).get(
                        origin,
                    ),
                ).toBe(next);

                await server.stores.subdomain.deleteByUuid(otherSite.uuid);
                await server.stores.subdomain.create({
                    userId: owner.id,
                    subdomain: sub,
                });
                expect(await authService.appUidFromOrigin(origin)).toBe(
                    app.uid,
                );
                expect(
                    (await authService.appUidsFromOrigins([origin])).get(
                        origin,
                    ),
                ).toBe(app.uid);
            });
        });

        describe('after the origin-derived app is deleted', () => {
            const uidsFor = async (origin: string) => [
                await authService.appUidFromOrigin(origin),
                (await authService.appUidsFromOrigins([origin])).get(origin),
            ];

            const bootstrapAndDelete = async (
                origin: string,
                ownerUserId: number | null,
            ) => {
                const app = await server.stores.app.createFromOrigin(
                    await authService.appUidFromOrigin(origin),
                    authService.canonicalizeOrigin(origin),
                    { ownerUserId },
                );
                await server.stores.app.delete(app.id);
                return app.uid;
            };

            it("gives another user's site on the subdomain a new uid and returns the old one to the app's owner", async () => {
                const owner = await makeUser();
                const other = await makeUser();
                const sub = `gone-${Math.random().toString(36).slice(2, 10)}`;
                const origin = `https://${sub}.site.puter.localhost`;
                const ownSite = await server.stores.subdomain.create({
                    userId: owner.id,
                    subdomain: sub,
                });
                const uid = await bootstrapAndDelete(origin, owner.id);
                expect(await uidsFor(origin)).toEqual([uid, uid]);

                await server.stores.subdomain.deleteByUuid(ownSite.uuid);
                const unregistered = await uidsFor(origin);
                expect(unregistered[0]).not.toBe(uid);
                expect(unregistered[1]).toBe(unregistered[0]);

                const otherSite = await server.stores.subdomain.create({
                    userId: other.id,
                    subdomain: sub,
                });
                const next = await uidsFor(origin);
                expect(next[0]).not.toBe(uid);
                expect(next[1]).toBe(next[0]);

                await server.stores.subdomain.deleteByUuid(otherSite.uuid);
                await server.stores.subdomain.create({
                    userId: owner.id,
                    subdomain: sub,
                });
                expect(await uidsFor(origin)).toEqual([uid, uid]);
            });

            it('does not return an unowned deleted app uid to a hosted site', async () => {
                const owner = await makeUser();
                const sub = `gone-${Math.random().toString(36).slice(2, 10)}`;
                const origin = `https://${sub}.site.puter.localhost`;
                const uid = await bootstrapAndDelete(origin, null);
                await server.stores.subdomain.create({
                    userId: owner.id,
                    subdomain: sub,
                });
                expect(await authService.appUidFromOrigin(origin)).not.toBe(
                    uid,
                );
            });

            it('keeps the uid of an external origin', async () => {
                const origin = `https://gone-${uuidv4()}.example.com`;
                const uid = await bootstrapAndDelete(origin, null);
                expect(await uidsFor(origin)).toEqual([uid, uid]);
            });
        });
    });

    describe('appUidsFromOrigins', () => {
        it('matches appUidFromOrigin across hosting variants, an unknown external, and a repointed origin', async () => {
            const sub = `batch-${Math.random().toString(36).slice(2, 10)}`;
            const origins = [
                `https://${sub}.site.puter.localhost`,
                `https://${sub}.host.puter.localhost`,
                `http://${sub}.app.puter.localhost`,
                `https://external-${uuidv4()}.example.com`,
                `chrome-extension://${uuidv4()}`,
            ];

            const repointOrigin = `https://repoint-batch-${uuidv4()}.example.com`;
            const repointed = await server.stores.app.createFromOrigin(
                await authService.appUidFromOrigin(repointOrigin),
                authService.canonicalizeOrigin(repointOrigin),
            );
            await server.stores.app.update(repointed.id, {
                index_url: `https://repoint-new-${uuidv4()}.example.com`,
            });
            origins.push(repointOrigin);

            const expected = new Map<string, string>();
            for (const origin of origins) {
                expected.set(
                    origin,
                    await authService.appUidFromOrigin(origin),
                );
            }

            const batched = await authService.appUidsFromOrigins(origins);
            for (const origin of origins) {
                expect(batched.get(origin)).toBe(expected.get(origin));
            }
            // Every hosting variant of the same subdomain collapses to one uid.
            expect(batched.get(origins[0])).toBe(batched.get(origins[1]));
            expect(batched.get(origins[0])).toBe(batched.get(origins[2]));
            // The repointed origin moved on to a successor uid, not the
            // stale row's.
            expect(batched.get(repointOrigin)).not.toBe(repointed.uid);
        });

        it('resolves unparseable origins to null instead of throwing', async () => {
            const result = await authService.appUidsFromOrigins([
                'not-a-url',
                'javascript:alert(document.domain)',
            ]);
            expect(result.get('not-a-url')).toBeNull();
            expect(result.get('javascript:alert(document.domain)')).toBeNull();
        });

        it('resolves a blocked origin to null without throwing or affecting other origins', async () => {
            const blockedHost = `blocked-batch-${uuidv4()}.example.com`;
            await server.clients.db.write(
                'INSERT INTO `blocked_app_origins` (`domain`, `include_subdomains`) VALUES (?, ?)',
                [blockedHost, 0],
            );
            (
                server.services.appOriginBlocklist as { invalidate: () => void }
            ).invalidate();

            const okOrigin = `https://ok-batch-${uuidv4()}.example.com`;
            const expectedOk = await authService.appUidFromOrigin(okOrigin);

            const result = await authService.appUidsFromOrigins([
                `https://${blockedHost}`,
                okOrigin,
            ]);
            expect(result.get(`https://${blockedHost}`)).toBeNull();
            expect(result.get(okOrigin)).toBe(expectedOk);
        });

        it('prefers a private row over an older public stub, breaking ties by lowest id, in one batch', async () => {
            const user = await makeUser();
            const sub = `batch-priv-${Math.random().toString(36).slice(2, 10)}`;
            await server.stores.app.createFromOrigin(
                `app-${uuidv4()}`,
                `https://${sub}.host.puter.localhost`,
                { ownerUserId: user.id },
            );
            const realUid = `app-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`, `is_private`) VALUES (?, ?, ?, ?, ?, ?)',
                [
                    realUid,
                    `real-${sub}`,
                    'Real app',
                    `https://${sub}.app.puter.localhost`,
                    user.id,
                    1,
                ],
            );

            const origin = `https://${sub}.host.puter.localhost`;
            const result = await authService.appUidsFromOrigins([origin]);
            expect(result.get(origin)).toBe(realUid);
        });

        it('a private row on one index_url variant wins over a lower-id public row on another, in both paths', async () => {
            // Both rows match the same origin's candidate set but live under
            // different exact `index_url` strings — the winners reduction has
            // to look across every matching variant, not just one.
            const base = `https://variant-${uuidv4()}.example.com`;
            const publicUid = `app-${uuidv4()}`;
            const privateUid = `app-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `is_private`) VALUES (?, ?, ?, ?, ?)',
                [publicUid, `pub-${uuidv4()}`, 'Public', `${base}/`, 0],
            );
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `is_private`) VALUES (?, ?, ?, ?, ?)',
                [
                    privateUid,
                    `priv-${uuidv4()}`,
                    'Private',
                    `${base}/index.html`,
                    1,
                ],
            );

            await expect(authService.appUidFromOrigin(base)).resolves.toBe(
                privateUid,
            );
            const batched = await authService.appUidsFromOrigins([base]);
            expect(batched.get(base)).toBe(privateUid);
        });

        it('does not cross-assign uids between origins that each have their own canonical row', async () => {
            const subA = `batch-cross-a-${Math.random().toString(36).slice(2, 8)}`;
            const subB = `batch-cross-b-${Math.random().toString(36).slice(2, 8)}`;
            const originA = `https://${subA}.site.puter.localhost`;
            const originB = `https://${subB}.site.puter.localhost`;
            const appA = await server.stores.app.createFromOrigin(
                await authService.appUidFromOrigin(originA),
                authService.canonicalizeOrigin(originA),
            );
            const appB = await server.stores.app.createFromOrigin(
                await authService.appUidFromOrigin(originB),
                authService.canonicalizeOrigin(originB),
            );

            const result = await authService.appUidsFromOrigins([
                originA,
                originB,
            ]);
            expect(result.get(originA)).toBe(appA.uid);
            expect(result.get(originB)).toBe(appB.uid);
        });
    });

    describe('subdomainOwnerIdFromOrigin', () => {
        // Test servers inherit the four hosting domains (production:
        // puter.site / puter.host / puter.app / puter.dev) from
        // config.default.json.
        it.each([
            'site.puter.localhost',
            'host.puter.localhost',
            'app.puter.localhost',
            'dev.puter.localhost',
        ])(
            'returns the subdomain owner for an origin under %s',
            async (hostingDomain) => {
                const user = await makeUser();
                const subdomain = `own-${Math.random().toString(36).slice(2, 10)}`;
                await server.stores.subdomain.create({
                    userId: user.id,
                    subdomain,
                });
                await expect(
                    authService.subdomainOwnerIdFromOrigin(
                        `https://${subdomain}.${hostingDomain}`,
                    ),
                ).resolves.toBe(user.id);
            },
        );

        it('matches a hosted origin that carries an explicit port', async () => {
            const user = await makeUser();
            const subdomain = `own-${Math.random().toString(36).slice(2, 10)}`;
            await server.stores.subdomain.create({
                userId: user.id,
                subdomain,
            });
            await expect(
                authService.subdomainOwnerIdFromOrigin(
                    `http://${subdomain}.site.puter.localhost:4100`,
                ),
            ).resolves.toBe(user.id);
        });

        it('returns null for an origin outside the hosting domains', async () => {
            await expect(
                authService.subdomainOwnerIdFromOrigin(
                    `https://external-${uuidv4()}.example.com`,
                ),
            ).resolves.toBeNull();
        });

        it('returns null for a subdomain of the main domain', async () => {
            // `<sub>.puter.localhost` sits under the main `domain`, not a
            // hosting domain — no owner resolves even when a subdomain row
            // with the same name exists.
            const user = await makeUser();
            const subdomain = `own-${Math.random().toString(36).slice(2, 10)}`;
            await server.stores.subdomain.create({
                userId: user.id,
                subdomain,
            });
            await expect(
                authService.subdomainOwnerIdFromOrigin(
                    `https://${subdomain}.puter.localhost`,
                ),
            ).resolves.toBeNull();
        });

        it('returns null for an unregistered subdomain and for the apex host', async () => {
            await expect(
                authService.subdomainOwnerIdFromOrigin(
                    `https://ghost-${uuidv4().slice(0, 8)}.site.puter.localhost`,
                ),
            ).resolves.toBeNull();
            await expect(
                authService.subdomainOwnerIdFromOrigin(
                    'https://site.puter.localhost',
                ),
            ).resolves.toBeNull();
        });

        it('returns null for an unparseable origin', async () => {
            await expect(
                authService.subdomainOwnerIdFromOrigin('not-a-url'),
            ).resolves.toBeNull();
        });

        it('resolves a custom domain to its site owner', async () => {
            const user = await makeUser();
            const subdomain = `own-${Math.random().toString(36).slice(2, 10)}`;
            await server.stores.subdomain.create({
                userId: user.id,
                subdomain,
            });
            const host = `cd-${uuidv4().slice(0, 8)}.example.com`;
            const resolveHost = (
                _key: unknown,
                data: { host: string; result: { subdomain: string | null } },
            ) => {
                if (data.host === host) data.result.subdomain = subdomain;
            };
            const config = (
                authService as unknown as { config: Record<string, unknown> }
            ).config;
            config.custom_domains_enabled = true;
            server.clients.event.on('site.resolveHost', resolveHost);
            try {
                await expect(
                    authService.subdomainOwnerIdFromOrigin(`https://${host}`),
                ).resolves.toBe(user.id);
                // A private app can't take another user's custom domain.
                await expect(
                    authService.originHeldByOtherUser(
                        `https://${host}/`,
                        user.id + 1,
                    ),
                ).resolves.toBe(true);
                await expect(
                    authService.originHeldByOtherUser(
                        `https://${host}/`,
                        user.id,
                    ),
                ).resolves.toBe(false);
            } finally {
                server.clients.event.off('site.resolveHost', resolveHost);
                delete config.custom_domains_enabled;
            }
        });
    });

    describe('app origin blocklist enforcement', () => {
        // The blocklist service caches with a TTL, so seed the row then
        // invalidate the in-memory snapshot to force a reload for the test.
        const blockOrigin = async (
            domain: string,
            includeSubdomains = false,
        ) => {
            await server.clients.db.write(
                'INSERT INTO `blocked_app_origins` (`domain`, `include_subdomains`) VALUES (?, ?)',
                [domain, includeSubdomains ? 1 : 0],
            );
            (
                server.services.appOriginBlocklist as {
                    invalidate: () => void;
                }
            ).invalidate();
        };

        it('appUidFromOrigin throws 403 app_blocked for a blocked exact host', async () => {
            const host = `blocked-${uuidv4()}.example.com`;
            await blockOrigin(host);
            await expect(
                authService.appUidFromOrigin(`https://${host}/`),
            ).rejects.toMatchObject({
                statusCode: 403,
                legacyCode: 'app_blocked',
            });
        });

        it('appUidFromOrigin throws for a subdomain of an include_subdomains entry', async () => {
            const apex = `evil-${uuidv4()}.example.com`;
            await blockOrigin(apex, true);
            await expect(
                authService.appUidFromOrigin(`https://app.${apex}/`),
            ).rejects.toMatchObject({
                statusCode: 403,
                legacyCode: 'app_blocked',
            });
        });

        it('appUidFromOrigin still resolves an unrelated origin', async () => {
            const uid = await authService.appUidFromOrigin(
                `https://fine-${uuidv4()}.example.com/`,
            );
            expect(uid).toMatch(/^app-/);
        });

        it('rejects an already-issued app token once its origin is blocked', async () => {
            const user = await makeUser();
            const host = `late-block-${uuidv4()}.example.com`;
            const appUid = `app-${uuidv4()}`;
            // App row carries the to-be-blocked host as its index_url.
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
                [appUid, `n-${appUid}`, `t-${appUid}`, `https://${host}/`, 1],
            );
            const appToken = await authService.getUserAppToken(
                {
                    user: {
                        id: user.id,
                        uuid: user.uuid,
                        username: user.username,
                    },
                } as Actor,
                appUid,
            );

            // Before blocking the token authenticates normally.
            const ok = await authService.authenticate(appToken);
            expect(ok.actor?.app?.uid).toBe(appUid);

            // After blocking the same token is rejected with the blocked signal.
            await blockOrigin(host);
            const blocked = await authService.authenticate(appToken);
            expect(blocked.actor).toBeUndefined();
            expect(blocked.blocked).toBeTruthy();
        });

        it('rejects an already-issued app access token once its origin is blocked', async () => {
            const user = await makeUser();
            const host = `late-block-at-${uuidv4()}.example.com`;
            const appUid = `app-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
                [appUid, `n-${appUid}`, `t-${appUid}`, `https://${host}/`, 1],
            );
            const accessToken = server.services.token.sign(
                'auth',
                {
                    type: 'access-token',
                    token_uid: uuidv4(),
                    user_uid: user.uuid,
                    app_uid: appUid,
                },
                { expiresIn: '5m' },
            );

            const ok = await authService.authenticate(accessToken);
            expect(ok.actor?.accessToken?.issuer.app?.uid).toBe(appUid);

            await blockOrigin(host);
            const blocked = await authService.authenticate(accessToken);
            expect(blocked.actor).toBeUndefined();
            expect(blocked.blocked).toBeTruthy();
        });

        it('appUidFromOrigin blocks the trailing-dot spelling of a blocked host', async () => {
            const host = `blocked-dot-${uuidv4()}.example.com`;
            await blockOrigin(host);
            await expect(
                authService.appUidFromOrigin(`https://${host}./`),
            ).rejects.toMatchObject({
                statusCode: 403,
                legacyCode: 'app_blocked',
            });
        });

        it('appUidFromOrigin resolves the trailing-dot spelling to the same uid', async () => {
            const host = `dot-${uuidv4()}.example.com`;
            const plain = await authService.appUidFromOrigin(
                `https://${host}/`,
            );
            const dotted = await authService.appUidFromOrigin(
                `https://${host}./`,
            );
            expect(dotted).toBe(plain);
        });
    });

    describe('getUserAppToken', () => {
        it('throws 403 when actor has no user', async () => {
            await expect(
                authService.getUserAppToken(
                    { user: undefined } as unknown as Actor,
                    'app-foo',
                ),
            ).rejects.toThrow(/Actor must be a user/);
        });

        it('signs an app-under-user JWT carrying user_uid + app_uid', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const appUid = `app-${uuidv4()}`;
            const token = await authService.getUserAppToken(actor, appUid);
            const decoded = server.services.token.verify('auth', token) as {
                type: string;
                user_uid: string;
                app_uid: string;
            };
            expect(decoded.type).toBe('app-under-user');
            expect(decoded.user_uid).toBe(user.uuid);
            expect(decoded.app_uid).toBe(appUid);
        });

        it('binds the JWT to a kind="app" session row and reuses it on repeat calls', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const appUid = `app-${uuidv4()}`;
            const first = await authService.getUserAppToken(actor, appUid);
            const second = await authService.getUserAppToken(actor, appUid);
            const decodedFirst = server.services.token.verify(
                'auth',
                first,
            ) as { session_uid: string };
            const decodedSecond = server.services.token.verify(
                'auth',
                second,
            ) as { session_uid: string };
            // Idempotent per (user_id, app_uid) — both tokens reference the
            // same app session row.
            expect(decodedFirst.session_uid).toBe(decodedSecond.session_uid);
        });

        // Delegation scope: a scoped actor (app-under-user or access-token)
        // may only mint a token for its own app; only a root user session
        // may request a token for an arbitrary app.
        it('lets an app actor mint a token for its own app', async () => {
            const user = await makeUser();
            const ownApp = `app-${uuidv4()}`;
            const actor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
                app: { uid: ownApp },
            });
            const token = await authService.getUserAppToken(actor, ownApp);
            const decoded = server.services.token.verify('auth', token) as {
                app_uid: string;
            };
            expect(decoded.app_uid).toBe(ownApp);
        });

        it('refuses an app actor minting a token for a different app (403)', async () => {
            const user = await makeUser();
            const actor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
                app: { uid: `app-${uuidv4()}` },
            });
            await expect(
                authService.getUserAppToken(actor, `app-${uuidv4()}`),
            ).rejects.toMatchObject({
                statusCode: 403,
                legacyCode: 'forbidden',
            });
        });

        it('refuses an access-token actor minting an app token (403)', async () => {
            const user = await makeUser();
            const issuer = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
                accessToken: {
                    uid: `tok-${uuidv4()}`,
                    issuer,
                    authorized: null,
                },
            } as Actor;
            await expect(
                authService.getUserAppToken(actor, `app-${uuidv4()}`),
            ).rejects.toMatchObject({
                statusCode: 403,
                legacyCode: 'forbidden',
            });
        });

        it('lets a root user session mint a token for any app', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const anyApp = `app-${uuidv4()}`;
            const token = await authService.getUserAppToken(actor, anyApp);
            const decoded = server.services.token.verify('auth', token) as {
                app_uid: string;
            };
            expect(decoded.app_uid).toBe(anyApp);
        });
    });

    describe('createAccessToken / revokeAccessToken', () => {
        it('creates a verifiable access-token JWT for a user actor', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const jwt = await authService.createAccessToken(actor, [
                [`user:${user.uuid}:email:read`],
            ]);
            const decoded = server.services.token.verify('auth', jwt) as {
                type: string;
                user_uid: string;
                token_uid: string;
            };
            expect(decoded.type).toBe('access-token');
            expect(decoded.user_uid).toBe(user.uuid);
            expect(decoded.token_uid).toBeTruthy();
        });

        it('revokeAccessToken removes by JWT (signature-verified ownership)', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const jwt = await authService.createAccessToken(actor, [
                [`user:${user.uuid}:email:read`],
            ]);
            await authService.revokeAccessToken(actor, jwt);

            // Row is gone.
            const decoded = server.services.token.verify('auth', jwt) as {
                token_uid: string;
            };
            const rows = (await server.clients.db.read(
                'SELECT 1 FROM `access_token_permissions` WHERE `token_uid` = ? LIMIT 1',
                [decoded.token_uid],
            )) as unknown[];
            expect(rows).toHaveLength(0);
        });

        // Only a full-access token is admitted to a socket, so only its revoke
        // is worth a cluster-wide eviction broadcast.
        it('announces a revoked full-access token, and no other kind', async () => {
            const user = await makeUser();
            const actor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
            });
            const emit = vi.spyOn(server.clients.event, 'emit');
            const announced = () =>
                emit.mock.calls.filter(
                    (c) => c[0] === 'outer.auth.access-token.revoked',
                ).length;

            const scoped = await authService.createAccessToken(actor, [
                [`user:${user.uuid}:email:read`],
            ]);
            await authService.revokeAccessToken(actor, scoped);
            expect(announced()).toBe(0);

            const full = await authService.createAccessToken(actor, [
                [FULL_API_ACCESS],
            ]);
            await authService.revokeAccessToken(actor, full);
            expect(announced()).toBe(1);

            emit.mockRestore();
        });

        it('announces a desktop app token it replaces past its max age', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user);
            const actor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
                session: { uid: String(session.uuid), kind: 'web' },
            });
            const app = { uid: `app-${uuidv4()}`, title: 'Retire probe' };
            const { token } = await authService.getGodmodeAppToken(actor, app);
            const { token_uid } = server.services.token.verify<{
                token_uid: string;
            }>('auth', token);

            const emit = vi.spyOn(server.clients.event, 'emit');
            const later = Date.now() + 8 * 24 * 60 * 60 * 1000;
            vi.spyOn(Date, 'now').mockReturnValue(later);
            try {
                await authService.getGodmodeAppToken(actor, app);
                expect(emit).toHaveBeenCalledWith(
                    'outer.auth.access-token.revoked',
                    { token_uid },
                    {},
                );
                // That would close the desktop's own socket too.
                expect(emit).not.toHaveBeenCalledWith(
                    'outer.auth.sessions.revoked',
                    expect.anything(),
                    expect.anything(),
                );
            } finally {
                vi.mocked(Date.now).mockRestore();
                emit.mockRestore();
            }
        });

        it('revokeAccessToken rejects with 404 when the token belongs to another user', async () => {
            const u1 = await makeUser();
            const u2 = await makeUser();
            const a1 = {
                user: { id: u1.id, uuid: u1.uuid, username: u1.username },
            } as Actor;
            const a2 = {
                user: { id: u2.id, uuid: u2.uuid, username: u2.username },
            } as Actor;
            const jwt = await authService.createAccessToken(a1, [
                [`user:${u1.uuid}:email:read`],
            ]);
            await expect(
                authService.revokeAccessToken(a2, jwt),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it('revokeAccessToken removes by raw token UUID when the actor is the authorizer', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const jwt = await authService.createAccessToken(actor, [
                [`user:${user.uuid}:email:read`],
            ]);
            const decoded = server.services.token.verify('auth', jwt) as {
                token_uid: string;
            };
            await authService.revokeAccessToken(actor, decoded.token_uid);
            const rows = (await server.clients.db.read(
                'SELECT 1 FROM `access_token_permissions` WHERE `token_uid` = ? LIMIT 1',
                [decoded.token_uid],
            )) as unknown[];
            expect(rows).toHaveLength(0);
        });

        it('revokeAccessToken throws 400 on a JWT that is not an access-token', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const sessionJwt = server.services.token.sign('auth', {
                type: 'session',
                version: '0.0.0',
                uuid: uuidv4(),
                user_uid: user.uuid,
            });
            await expect(
                authService.revokeAccessToken(actor, sessionJwt),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('revokeAccessToken throws 403 when the actor has no user', async () => {
            await expect(
                authService.revokeAccessToken(
                    { user: undefined } as unknown as Actor,
                    'whatever',
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        // Regression for the post-#1001 token-inval check: an
        // app-under-user actor must be able to mint a token for a file
        // inside its own AppData. Without the `app-owns-appdata`
        // implicator the issuer-subset gate 403s these — even though
        // ACLService already allows the equivalent fs.read via its own
        // short-circuit. puter-js getReadURL is the canonical caller.
        it('app-under-user actor can mint fs:<uuid>:read for a file inside its own AppData', async () => {
            const user = await makeUser();
            await generateDefaultFsentries(
                server.clients.db,
                server.stores.user,
                user,
            );
            const appUid = `app-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
                [
                    appUid,
                    `n-${appUid}`,
                    `t-${appUid}`,
                    `https://${appUid}.example/`,
                    user.id,
                ],
            );

            const appDataPath = `/${user.username}/AppData/${appUid}`;
            await server.services.fs.mkdir(user.id, {
                path: appDataPath,
                createMissingParents: true,
            } as never);
            const body = Buffer.from('hello');
            await server.services.fs.write(user.id, {
                fileMetadata: {
                    path: `${appDataPath}/note.txt`,
                    size: body.byteLength,
                    contentType: 'text/plain',
                },
                fileContent: body,
            } as never);
            const fileEntry = await server.stores.fsEntry.getEntryByPath(
                `${appDataPath}/note.txt`,
            );
            expect(fileEntry).not.toBeNull();

            const appActor: Actor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
                app: { id: 0, uid: appUid },
            });

            const jwt = await authService.createAccessToken(appActor, [
                [`fs:${fileEntry!.uuid}:read`],
            ]);
            expect(typeof jwt).toBe('string');
        });

        // Negative side of the implicator: a file the user owns but
        // that lives *outside* the app's AppData must still be
        // rejected — the issuer-subset gate is the only thing
        // preventing an authorized app from minting a token over
        // arbitrary user-owned uuids.
        it('app-under-user actor cannot mint fs:<uuid>:read for a user-owned file outside its AppData', async () => {
            const user = await makeUser();
            await generateDefaultFsentries(
                server.clients.db,
                server.stores.user,
                user,
            );
            const appUid = `app-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
                [
                    appUid,
                    `n-${appUid}`,
                    `t-${appUid}`,
                    `https://${appUid}.example/`,
                    user.id,
                ],
            );

            const body = Buffer.from('secret');
            await server.services.fs.write(user.id, {
                fileMetadata: {
                    path: `/${user.username}/Documents/secret.txt`,
                    size: body.byteLength,
                    contentType: 'text/plain',
                },
                fileContent: body,
            } as never);
            const fileEntry = await server.stores.fsEntry.getEntryByPath(
                `/${user.username}/Documents/secret.txt`,
            );
            expect(fileEntry).not.toBeNull();

            const appActor: Actor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
                app: { id: 0, uid: appUid },
            });

            await expect(
                authService.createAccessToken(appActor, [
                    [`fs:${fileEntry!.uuid}:read`],
                ]),
            ).rejects.toMatchObject({
                statusCode: 403,
                legacyCode: 'forbidden',
            });
        });

        describe('fs: scopes held through a parent folder', () => {
            const ownerWithFolder = async () => {
                const owner = await makeUser();
                await generateDefaultFsentries(
                    server.clients.db,
                    server.stores.user,
                    owner,
                );
                const folder = `/${owner.username}/Documents/album`;
                await server.services.fs.mkdir(owner.id, {
                    path: folder,
                } as never);
                const body = Buffer.from('pixels');
                await server.services.fs.write(owner.id, {
                    fileMetadata: {
                        path: `${folder}/photo.png`,
                        size: body.byteLength,
                        contentType: 'image/png',
                    },
                    fileContent: body,
                } as never);
                const ownerActor = makeActor({
                    user: {
                        id: owner.id,
                        uuid: owner.uuid,
                        username: owner.username,
                    },
                });
                return {
                    owner,
                    ownerActor,
                    folderEntry: (await server.stores.fsEntry.getEntryByPath(
                        folder,
                    ))!,
                    fileEntry: (await server.stores.fsEntry.getEntryByPath(
                        `${folder}/photo.png`,
                    ))!,
                };
            };

            it('lets an app with a folder grant mint a read token for a file inside', async () => {
                const { owner, ownerActor, folderEntry, fileEntry } =
                    await ownerWithFolder();
                const appUid = `app-${uuidv4()}`;
                await server.clients.db.write(
                    'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
                    [
                        appUid,
                        `n-${appUid}`,
                        `t-${appUid}`,
                        `https://${appUid}.example/`,
                        owner.id,
                    ],
                );
                const [app] = (await server.clients.db.read(
                    'SELECT `id` FROM `apps` WHERE `uid` = ?',
                    [appUid],
                )) as Array<{ id: number }>;
                await server.services.permission.grantUserAppPermission(
                    ownerActor,
                    appUid,
                    `fs:${folderEntry.uuid}:read`,
                );
                const appActor = makeActor({
                    user: ownerActor.user,
                    app: { id: app!.id, uid: appUid },
                });

                const jwt = await authService.createAccessToken(appActor, [
                    [`fs:${fileEntry.uuid}:read`],
                ]);
                const { actor: tokenActor } =
                    await authService.authenticate(jwt);
                const acl = server.services.acl;
                expect(
                    await acl.check(
                        tokenActor!,
                        acl.fsDescriptor(fileEntry.path),
                        'read',
                    ),
                ).toBe(true);
                await expect(
                    authService.createAccessToken(appActor, [
                        [`fs:${fileEntry.uuid}:write`],
                    ]),
                ).rejects.toMatchObject({ statusCode: 403 });
            });

            it('lets a share recipient mint a read token for a file in a shared folder', async () => {
                const { ownerActor, folderEntry, fileEntry } =
                    await ownerWithFolder();
                const recipient = await makeUser();
                const recipientActor = makeActor({
                    user: {
                        id: recipient.id,
                        uuid: recipient.uuid,
                        username: recipient.username,
                    },
                });
                await expect(
                    authService.createAccessToken(recipientActor, [
                        [`fs:${fileEntry.uuid}:read`],
                    ]),
                ).rejects.toMatchObject({ statusCode: 403 });

                await server.services.permission.grantUserUserPermission(
                    ownerActor,
                    recipient.username,
                    `fs:${folderEntry.uuid}:read`,
                );
                const jwt = await authService.createAccessToken(
                    recipientActor,
                    [[`fs:${fileEntry.uuid}:read`]],
                );
                const { actor: tokenActor } =
                    await authService.authenticate(jwt);
                const acl = server.services.acl;
                expect(
                    await acl.check(
                        tokenActor!,
                        acl.fsDescriptor(fileEntry.path),
                        'read',
                    ),
                ).toBe(true);
            });
        });

        // -- Full-API-access tokens --

        it('mints a full-access token for a user actor and stores the label', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const jwt = await authService.createAccessToken(
                actor,
                [[FULL_API_ACCESS]],
                { label: 'My CLI' },
            );
            const decoded = server.services.token.verify('auth', jwt) as {
                type: string;
                token_uid: string;
                session_uid: string;
                full_access?: boolean;
            };
            expect(decoded.type).toBe('access-token');

            // Full access is carried as a signed claim — NOT a stored grant.
            expect(decoded.full_access).toBe(true);
            const permRows = (await server.clients.db.read(
                'SELECT `permission` FROM `access_token_permissions` WHERE `token_uid` = ?',
                [decoded.token_uid],
            )) as Array<{ permission: string }>;
            expect(permRows).toHaveLength(0);

            // The label lands on the access-token session row so it shows
            // (and is revocable) in the manage-sessions UI.
            const sessRows = (await server.clients.db.read(
                'SELECT `label`, `kind` FROM `sessions` WHERE `uuid` = ?',
                [decoded.session_uid],
            )) as Array<{ label: string; kind: string }>;
            expect(sessRows[0]?.kind).toBe('access_token');
            expect(sessRows[0]?.label).toBe('My CLI');
        });

        it('full-access token resolves any permission the issuing user holds, but a scoped token does not', async () => {
            const user = await makeUser();
            await generateDefaultFsentries(
                server.clients.db,
                server.stores.user,
                user,
            );
            const body = Buffer.from('secret');
            await server.services.fs.write(user.id, {
                fileMetadata: {
                    path: `/${user.username}/Documents/secret.txt`,
                    size: body.byteLength,
                    contentType: 'text/plain',
                },
                fileContent: body,
            } as never);
            const fileEntry = await server.stores.fsEntry.getEntryByPath(
                `/${user.username}/Documents/secret.txt`,
            );
            expect(fileEntry).not.toBeNull();

            const userActor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;

            // Full-access token: the owner fs:read resolves *through the
            // issuer*, even though the token holds no fs grant of its own.
            const fullJwt = await authService.createAccessToken(userActor, [
                [FULL_API_ACCESS],
            ]);
            const fullActor = await authService.authenticateFromToken(fullJwt);
            expect(fullActor).toBeTruthy();
            // The signed claim is surfaced on the actor — this flag is what the
            // resource gate and the permission scan both key off.
            expect(fullActor!.accessToken?.fullAccess).toBe(true);
            expect(
                await server.services.permission.check(
                    fullActor!,
                    `fs:${fileEntry!.uuid}:read`,
                ),
            ).toBe(true);

            // A scoped token (granted an unrelated permission) gets NO owner
            // fs access — access-token actors are excluded from the owner
            // implicator, so this stays the pre-existing behaviour.
            const scopedJwt = await authService.createAccessToken(userActor, [
                [`user:${user.uuid}:email:read`],
            ]);
            const scopedActor =
                await authService.authenticateFromToken(scopedJwt);
            expect(scopedActor).toBeTruthy();
            expect(scopedActor!.accessToken?.fullAccess).toBeFalsy();
            expect(
                await server.services.permission.check(
                    scopedActor!,
                    `fs:${fileEntry!.uuid}:read`,
                ),
            ).toBe(false);
        });
    });

    describe('private-asset / public hosted-actor tokens', () => {
        it('cookie names and options shape', () => {
            expect(HOSTED_ASSET_COOKIES.private.legacyName).toBe(
                'puter.private.asset.token',
            );
            expect(HOSTED_ASSET_COOKIES.public.legacyName).toBe(
                'puter.public.hosted.actor.token',
            );
            const opts = authService.getHostedAssetCookieOptions({
                requestHostname: 'example.test',
            });
            expect(opts.httpOnly).toBe(true);
            expect(opts.path).toBe('/');
            expect(typeof opts.maxAge).toBe('number');
            expect(opts.hostname).toBe('example.test');
        });

        it('private-asset token round-trips and validates session binding', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const sessionUuid = (session as { uuid: string }).uuid;
            const appUid = `app-${uuidv4()}`;
            const token = await authService.createHostedAssetToken('private', {
                appUid,
                userUid: user.uuid,
                sessionUuid,
                subdomain: 'priv',
            });
            const decoded = await authService.verifyHostedAssetToken(
                'private',
                token,
                {
                    appUid,
                    subdomain: 'priv',
                },
            );
            expect(decoded.userUid).toBe(user.uuid);
            expect(decoded.appUid).toBe(appUid);
            expect(decoded.subdomain).toBe('priv');
            // v2 cookies carry the *asset* session row's uuid, not the
            // web session's. The asset row is parented to the web
            // session so logout cascade still invalidates the cookie.
            expect(typeof decoded.sessionUuid).toBe('string');
            expect(decoded.sessionUuid).not.toBe(sessionUuid);
        });

        it('verifying a private token throws 401 when expected app_uid mismatches', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const appA = `app-${uuidv4()}`;
            const appB = `app-${uuidv4()}`;
            const token = await authService.createHostedAssetToken('private', {
                appUid: appA,
                userUid: user.uuid,
                sessionUuid: (session as { uuid: string }).uuid,
            });
            await expect(
                authService.verifyHostedAssetToken('private', token, {
                    appUid: appB,
                }),
            ).rejects.toMatchObject({ statusCode: 401 });
        });

        it('verifying a private token throws 401 when the bound session is gone', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const sessionUuid = (session as { uuid: string }).uuid;
            const token = await authService.createHostedAssetToken('private', {
                appUid: `app-${uuidv4()}`,
                userUid: user.uuid,
                sessionUuid,
            });
            await authService.revokeSession(sessionUuid);
            await expect(
                authService.verifyHostedAssetToken('private', token),
            ).rejects.toMatchObject({ statusCode: 401 });
        });

        it('public hosted-actor token round-trips and enforces expectations', async () => {
            const user = await makeUser();
            const appUid = `app-${uuidv4()}`;
            const token = await authService.createHostedAssetToken('public', {
                appUid,
                userUid: user.uuid,
                host: 'host.example',
            });
            const decoded = await authService.verifyHostedAssetToken(
                'public',
                token,
                {
                    appUid,
                    host: 'host.example',
                },
            );
            expect(decoded.userUid).toBe(user.uuid);
            expect(decoded.appUid).toBe(appUid);
            expect(decoded.host).toBe('host.example');
        });

        it('verifying as public rejects a private-kind token (kind mismatch)', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const privateToken = await authService.createHostedAssetToken(
                'private',
                {
                    appUid: `app-${uuidv4()}`,
                    userUid: user.uuid,
                    sessionUuid: (session as { uuid: string }).uuid,
                },
            );
            await expect(
                authService.verifyHostedAssetToken('public', privateToken),
            ).rejects.toThrow();
        });

        // -- v2 hosted-asset migration --

        it('v2 cookie names', () => {
            expect(HOSTED_ASSET_COOKIES.private.name).toBe(
                'puter_private_asset_token_v2',
            );
            expect(HOSTED_ASSET_COOKIES.public.name).toBe(
                'puter_public_hosted_actor_token_v2',
            );
        });

        it('private-asset v2 token carries auth_id pulled from the web session', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const sessionUuid = (session as { uuid: string }).uuid;
            const token = await authService.createHostedAssetToken('private', {
                appUid: `app-${uuidv4()}`,
                userUid: user.uuid,
                sessionUuid,
            });
            const decoded = await authService.verifyHostedAssetToken(
                'private',
                token,
            );
            expect(decoded.authId).toBe(user.uuid);
        });

        it('public hosted-actor v2 token carries auth_id pulled from the web session', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const sessionUuid = (session as { uuid: string }).uuid;
            const token = await authService.createHostedAssetToken('public', {
                appUid: `app-${uuidv4()}`,
                userUid: user.uuid,
                sessionUuid,
                host: 'host.example',
            });
            const decoded = await authService.verifyHostedAssetToken(
                'public',
                token,
            );
            expect(decoded.authId).toBe(user.uuid);
        });

        it('verifying a public token 401s when the bound session is revoked', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const sessionUuid = (session as { uuid: string }).uuid;
            const token = await authService.createHostedAssetToken('public', {
                appUid: `app-${uuidv4()}`,
                userUid: user.uuid,
                sessionUuid,
                host: 'host.example',
            });
            await authService.revokeSession(sessionUuid);
            await expect(
                authService.verifyHostedAssetToken('public', token),
            ).rejects.toMatchObject({ statusCode: 401 });
        });

        it('private-asset cookie revoked when parent web session is revoked (cascade)', async () => {
            const user = await makeUser();
            const { session } = await authService.createSessionToken(user, {});
            const sessionUuid = (session as { uuid: string }).uuid;
            const token = await authService.createHostedAssetToken('private', {
                appUid: `app-${uuidv4()}`,
                userUid: user.uuid,
                sessionUuid,
            });
            // verify passes initially
            await authService.verifyHostedAssetToken('private', token);
            // revokeCascade on the parent kills the asset row too
            await authService.revokeSession(sessionUuid);
            await expect(
                authService.verifyHostedAssetToken('private', token),
            ).rejects.toMatchObject({ statusCode: 401 });
        });

        it.each([
            ['private', 'expectedPrivateHost', 'private-asset'],
            ['public', 'expectedHost', 'public hosted-actor'],
        ] as const)(
            'a %s token names its own host field and session in refusals',
            async (kind, hostField, tokenName) => {
                const user = await makeUser();
                const { session } = await authService.createSessionToken(
                    user,
                    {},
                );
                const sessionUuid = (session as { uuid: string }).uuid;
                const token = await authService.createHostedAssetToken(kind, {
                    appUid: `app-${uuidv4()}`,
                    userUid: user.uuid,
                    sessionUuid,
                    host: 'a.example',
                });

                await expect(
                    authService.verifyHostedAssetToken(kind, token, {
                        host: 'b.example',
                    }),
                ).rejects.toMatchObject({
                    statusCode: 401,
                    message: `hosted-asset token ${hostField} mismatch`,
                });
                await authService.revokeSession(sessionUuid);
                await expect(
                    authService.verifyHostedAssetToken(kind, token, {
                        host: 'a.example',
                    }),
                ).rejects.toMatchObject({
                    statusCode: 401,
                    message: `${tokenName} token session no longer valid`,
                    legacyCode: 'session_required',
                });
            },
        );

        it('a v1-signed hosted-asset cookie no longer verifies', async () => {
            // The gate treats this as a stale cookie and re-mints under v2, so
            // the only requirement here is that it does not verify.
            const user = await makeUser();
            const appUid = `app-${uuidv4()}`;
            const v1Token = jwt.sign(
                {
                    k: 'pr', // kind=private
                    uu: Buffer.from(
                        user.uuid.replace(/-/g, ''),
                        'hex',
                    ).toString('base64'),
                    au: Buffer.from(
                        appUid.slice('app-'.length).replace(/-/g, ''),
                        'hex',
                    ).toString('base64'),
                },
                'dev-jwt-secret-change-me',
            );
            await expect(
                authService.verifyHostedAssetToken('private', v1Token),
            ).rejects.toThrow();
        });
    });

    // ── Revoke coverage ─────────────────────────────────────────────

    describe('revokeAccessToken raw-uuid session-row coverage', () => {
        // The JWT-input branch has always flipped the session row's
        // revoked_at. The raw-uuid gap is closed by the
        // `sessions.access_token_uid` column, which lets revoke find
        // the row for v2-minted tokens even when no JWT was presented.

        it('soft-revokes the v2 session row when revoked by raw token_uid', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const jwt = await authService.createAccessToken(actor, [
                [`user:${user.uuid}:email:read`],
            ]);
            const decoded = server.services.token.verify('auth', jwt) as {
                token_uid: string;
                session_uid: string;
            };

            // Confirm session row is active before revoke.
            const before = await server.stores.session.getByUuid(
                decoded.session_uid,
            );
            expect(before).toBeTruthy();

            await authService.revokeAccessToken(actor, decoded.token_uid);

            // Row is soft-revoked, not just permissions-stripped.
            const after = await server.stores.session.getByUuid(
                decoded.session_uid,
            );
            expect(after).toBeNull();
        });

        it('revokes a full-access token by raw token_uid, which has no grant rows to resolve against', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const jwt = await authService.createAccessToken(actor, [
                [FULL_API_ACCESS],
            ]);
            const decoded = server.services.token.verify('auth', jwt) as {
                token_uid: string;
                session_uid: string;
            };

            await authService.revokeAccessToken(actor, decoded.token_uid);

            expect(
                await server.stores.session.getByUuid(decoded.session_uid),
            ).toBeNull();
            expect(await authService.authenticateFromToken(jwt)).toBeNull();
        });

        it('404s when another user names a full-access token by raw token_uid', async () => {
            const owner = await makeUser();
            const other = await makeUser();
            const ownerActor = {
                user: {
                    id: owner.id,
                    uuid: owner.uuid,
                    username: owner.username,
                },
            } as Actor;
            const otherActor = {
                user: {
                    id: other.id,
                    uuid: other.uuid,
                    username: other.username,
                },
            } as Actor;
            const jwt = await authService.createAccessToken(ownerActor, [
                [FULL_API_ACCESS],
            ]);
            const decoded = server.services.token.verify('auth', jwt) as {
                token_uid: string;
            };

            await expect(
                authService.revokeAccessToken(otherActor, decoded.token_uid),
            ).rejects.toMatchObject({ statusCode: 404 });
            expect(await authService.authenticateFromToken(jwt)).toBeTruthy();
        });

        const migratedTokenRow = async (userId: number) => {
            const legacyUid = uuidv4();
            const row = await server.stores.session.create(userId, {
                kind: 'access_token',
                legacy_token_uid: legacyUid,
                created_via: 'legacy_backfill',
            });
            return { legacyUid, rowUuid: row.uuid as string };
        };

        it('soft-revokes a migrated token row named by its legacy token uid', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const { legacyUid, rowUuid } = await migratedTokenRow(user.id);

            await authService.revokeAccessToken(actor, legacyUid);

            expect(await server.stores.session.getByUuid(rowUuid)).toBeNull();
        });

        it('404s for a raw uid that names no token row', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;

            await expect(
                authService.revokeAccessToken(actor, uuidv4()),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it("404s when another user names a migrated token's legacy uid", async () => {
            const owner = await makeUser();
            const other = await makeUser();
            const otherActor = {
                user: {
                    id: other.id,
                    uuid: other.uuid,
                    username: other.username,
                },
            } as Actor;
            const { legacyUid, rowUuid } = await migratedTokenRow(owner.id);

            await expect(
                authService.revokeAccessToken(otherActor, legacyUid),
            ).rejects.toMatchObject({ statusCode: 404 });
            expect(
                await server.stores.session.getByUuid(rowUuid),
            ).toBeTruthy();
        });
    });

    describe('tokens minted by a full-access token', () => {
        const fullAccessToken = async () => {
            const user = await makeUser();
            const userActor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
            });
            const jwt = await authService.createAccessToken(userActor, [
                [FULL_API_ACCESS],
            ]);
            const decoded = server.services.token.verify('auth', jwt) as {
                token_uid: string;
                session_uid: string;
                auth_id: string;
            };
            return { user, userActor, jwt, decoded };
        };

        const parentOf = async (token: string) => {
            const { session_uid } = server.services.token.verify(
                'auth',
                token,
            ) as { session_uid: string };
            const rows = (await server.clients.db.read(
                'SELECT `parent_session_id` FROM `sessions` WHERE `uuid` = ?',
                [session_uid],
            )) as Array<{ parent_session_id: string | null }>;
            return rows[0]?.parent_session_id;
        };

        /** A replica that has not seen any access-token row yet. */
        const lagTokenRows = () => {
            const db = server.clients.db;
            const original = db.read.bind(db);
            const spy = vi
                .spyOn(db, 'read')
                .mockImplementation(async (sql: string, params?: unknown[]) =>
                    sql.includes("FROM `sessions` WHERE `kind` = 'access_token'")
                        ? []
                        : original(sql, params),
                );
            return () => spy.mockRestore();
        };

        it('parents the child to the minting token row while the replica lags, and revoking it takes the child', async () => {
            const { user, userActor, jwt, decoded } = await fullAccessToken();
            const minter = await authService.authenticateFromToken(jwt);

            const restore = lagTokenRows();
            let child: string;
            try {
                child = await authService.createAccessToken(minter!, [
                    [`user:${user.uuid}:email:read`],
                ]);
            } finally {
                restore();
            }

            expect(await parentOf(child)).toBe(decoded.session_uid);
            expect(await authService.authenticateFromToken(child)).toBeTruthy();
            await authService.revokeAccessToken(userActor, jwt);
            expect(await authService.authenticateFromToken(child)).toBeNull();
        });

        it('carries the row whether auth read it from the cache or the database', async () => {
            const { jwt, decoded } = await fullAccessToken();
            const key = `sessions:v2:uuid:${decoded.session_uid}`;

            expect(await server.clients.redis.get(key)).toBeTruthy();
            const cached = await authService.authenticateFromToken(jwt);
            await server.clients.redis.del(key);
            const fromDb = await authService.authenticateFromToken(jwt);

            expect(cached?.accessToken?.sessionUid).toBe(decoded.session_uid);
            expect(fromDb?.accessToken?.sessionUid).toBe(decoded.session_uid);
        });

        it('looks the row up by token uid when the claim names no row of its own', async () => {
            const { user, decoded } = await fullAccessToken();
            const otherSession = await authService.createSessionToken(user, {});
            const claims = {
                type: 'access-token',
                version: '2',
                token_uid: decoded.token_uid,
                user_uid: user.uuid,
                auth_id: decoded.auth_id,
                full_access: true,
            };
            const unclaimed = server.services.token.sign('auth', claims);
            const misclaimed = server.services.token.sign('auth', {
                ...claims,
                session_uid: (otherSession.session as { uuid: string }).uuid,
            });

            for (const token of [unclaimed, misclaimed]) {
                const minter = await authService.authenticateFromToken(token);
                expect(minter?.accessToken?.sessionUid).toBeUndefined();
                const child = await authService.createAccessToken(minter!, [
                    [`user:${user.uuid}:email:read`],
                ]);
                expect(await parentOf(child)).toBe(decoded.session_uid);
            }
        });
    });

    describe('revokeSession on access-token rows', () => {
        // The manage-sessions UI only ever holds the session uuid — the
        // token itself is shown once at mint and never again — so revoking
        // by uuid has to be enough to both kill the token and clear what it
        // was allowed to do.

        it('stops a full-access token authenticating when revoked by session uuid', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const jwt = await authService.createAccessToken(actor, [
                [FULL_API_ACCESS],
            ]);
            const decoded = server.services.token.verify('auth', jwt) as {
                session_uid: string;
            };

            expect(await authService.authenticateFromToken(jwt)).toBeTruthy();

            await authService.revokeSession(decoded.session_uid);

            expect(await authService.authenticateFromToken(jwt)).toBeNull();
        });

        it('clears the grant manifest of a scoped token revoked by session uuid', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const jwt = await authService.createAccessToken(actor, [
                [`user:${user.uuid}:email:read`],
            ]);
            const decoded = server.services.token.verify('auth', jwt) as {
                token_uid: string;
                session_uid: string;
            };

            await authService.revokeSession(decoded.session_uid);

            const rows = (await server.clients.db.read(
                'SELECT 1 FROM `access_token_permissions` WHERE `token_uid` = ? LIMIT 1',
                [decoded.token_uid],
            )) as unknown[];
            expect(rows).toHaveLength(0);
            expect(await authService.authenticateFromToken(jwt)).toBeNull();
        });

        it('clears grants of token rows parented to a revoked session', async () => {
            const user = await makeUser();
            const parent = await server.stores.session.create(user.id, {
                kind: 'app',
            });
            const tokenUid = uuidv4();
            await server.stores.session.create(user.id, {
                kind: 'access_token',
                parent_session_id: parent.uuid,
                access_token_uid: tokenUid,
            });
            await server.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `authorizer_user_id`, `authorizer_app_id`, `permission`, `extra`) VALUES (?, ?, ?, ?, ?)',
                [tokenUid, user.id, null, 'driver:test:call', '{}'],
            );

            await authService.revokeSession(parent.uuid);

            const rows = (await server.clients.db.read(
                'SELECT 1 FROM `access_token_permissions` WHERE `token_uid` = ? LIMIT 1',
                [tokenUid],
            )) as unknown[];
            expect(rows).toHaveLength(0);
        });
    });

    describe('grant cleanup on every revoke path', () => {
        const seedTokenUnder = async (userId: number, parentUuid: string) => {
            const tokenUid = uuidv4();
            await server.stores.session.create(userId, {
                kind: 'access_token',
                parent_session_id: parentUuid,
                access_token_uid: tokenUid,
            });
            await server.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `authorizer_user_id`, `authorizer_app_id`, `permission`, `extra`) VALUES (?, ?, ?, ?, ?)',
                [tokenUid, userId, null, 'driver:test:call', '{}'],
            );
            return tokenUid;
        };
        const grantCount = async (tokenUid: string) =>
            (
                (await server.clients.db.read(
                    'SELECT 1 FROM `access_token_permissions` WHERE `token_uid` = ?',
                    [tokenUid],
                )) as unknown[]
            ).length;

        it('signing out drops the grants of tokens under the session and announces it', async () => {
            const user = await makeUser();
            const { token, session } = await authService.createSessionToken(
                user,
                {},
            );
            const sessionUuid = (session as { uuid: string }).uuid;
            const tokenUid = await seedTokenUnder(user.id, sessionUuid);
            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                await authService.removeSessionByToken(token);
                const announced = emit.mock.calls
                    .filter(([key]) => key === 'outer.auth.sessions.revoked')
                    .map(([, data]) => data as { session_uids: string[] });
                expect(announced).toHaveLength(1);
                expect(announced[0].session_uids).toContain(sessionUuid);
            } finally {
                emit.mockRestore();
            }
            expect(await grantCount(tokenUid)).toBe(0);
        });

        it('revokeAllSessions with apps drops the grants of their tokens', async () => {
            const user = await makeUser();
            const appSession = await server.stores.session.create(user.id, {
                kind: 'app',
                app_uid: `app-${uuidv4()}`,
            });
            const tokenUid = await seedTokenUnder(user.id, appSession.uuid);
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;

            await authService.revokeAllSessions(actor, { includeApps: true });

            expect(await grantCount(tokenUid)).toBe(0);
        });

        it('revoking every session of a user drops every token grant', async () => {
            const user = await makeUser();
            const web = await authService.createSessionToken(user, {});
            const tokenUid = await seedTokenUnder(
                user.id,
                (web.session as { uuid: string }).uuid,
            );

            await authService.revokeAllSessionsForUserId(user.id);

            expect(await grantCount(tokenUid)).toBe(0);
        });
    });

    describe('revokeAllSessions', () => {
        it('throws 403 when actor has no user', async () => {
            await expect(
                authService.revokeAllSessions({
                    user: undefined,
                } as unknown as Actor),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('revokes every web session except the caller by default', async () => {
            const user = await makeUser();
            const otherDevice = await authService.createSessionToken(user, {});
            const otherUuid = (otherDevice.session as { uuid: string }).uuid;
            const currentDevice = await authService.createSessionToken(
                user,
                {},
            );
            const currentUuid = (currentDevice.session as { uuid: string })
                .uuid;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
                session: { uid: currentUuid },
            } as unknown as Actor;

            await authService.revokeAllSessions(actor);

            // Caller's session survives.
            expect(
                await server.stores.session.getByUuid(currentUuid),
            ).toBeTruthy();
            // Other device's session is gone.
            expect(await server.stores.session.getByUuid(otherUuid)).toBeNull();
        });

        it('with includeCurrent=true also revokes the caller', async () => {
            const user = await makeUser();
            const currentDevice = await authService.createSessionToken(
                user,
                {},
            );
            const currentUuid = (currentDevice.session as { uuid: string })
                .uuid;
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
                session: { uid: currentUuid },
            } as unknown as Actor;

            await authService.revokeAllSessions(actor, {
                includeCurrent: true,
            });

            expect(
                await server.stores.session.getByUuid(currentUuid),
            ).toBeNull();
        });

        it('leaves app authorizations alone by default', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const appUid = `app-${uuidv4()}`;
            // Mint an app authorization (creates a kind='app' session row).
            await authService.getUserAppToken(actor, appUid);

            // Plus a web session that revoke-all should touch.
            const web = await authService.createSessionToken(user, {});
            const webUuid = (web.session as { uuid: string }).uuid;

            await authService.revokeAllSessions({
                user: actor.user,
                session: { uid: 'unrelated' },
            } as unknown as Actor);

            // Web is gone, app survives.
            expect(await server.stores.session.getByUuid(webUuid)).toBeNull();
            const appSession = await server.stores.session.getOrCreateApp(
                user.id,
                appUid,
            );
            expect(appSession?.revoked_at ?? null).toBeNull();
        });

        it('with includeApps=true also revokes app authorizations', async () => {
            const user = await makeUser();
            const actor = {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor;
            const appUid = `app-${uuidv4()}`;
            const appToken = await authService.getUserAppToken(actor, appUid);
            const appDecoded = server.services.token.verify(
                'auth',
                appToken,
            ) as {
                session_uid: string;
            };

            await authService.revokeAllSessions(
                {
                    user: actor.user,
                    session: { uid: 'unrelated' },
                } as unknown as Actor,
                { includeApps: true },
            );

            expect(
                await server.stores.session.getByUuid(appDecoded.session_uid),
            ).toBeNull();
        });
    });

    describe('revoking every session of a user', () => {
        const revokers: Array<
            [string, (user: { id: number }) => Promise<void>]
        > = [
            [
                'revokeAllSessions',
                (user) =>
                    authService.revokeAllSessions({
                        user,
                        session: { uid: 'unrelated' },
                    } as unknown as Actor),
            ],
            [
                'revokeInteractiveSessionsForUserId',
                (user) =>
                    authService.revokeInteractiveSessionsForUserId(user.id),
            ],
            [
                'revokeAllSessionsForUserId',
                (user) => authService.revokeAllSessionsForUserId(user.id),
            ],
        ];

        it.each(revokers)(
            '%s revokes a session the replica has not seen yet',
            async (_name, revoke) => {
                const user = await makeUser();
                const web = await authService.createSessionToken(user, {});
                const webUuid = (web.session as { uuid: string }).uuid;

                const db = server.clients.db;
                const original = db.read.bind(db);
                const read = vi
                    .spyOn(db, 'read')
                    .mockImplementation(
                        async (sql: string, params?: unknown[]) =>
                            sql.includes('FROM `sessions`')
                                ? []
                                : original(sql, params),
                    );
                // sqlite's `pread` goes through `read`; keep it on the primary.
                const pread = vi
                    .spyOn(db, 'pread')
                    .mockImplementation((sql: string, params?: unknown[]) =>
                        original(sql, params),
                    );
                try {
                    await revoke(user);
                } finally {
                    read.mockRestore();
                    pread.mockRestore();
                }

                expect(
                    await server.stores.session.getByUuid(webUuid),
                ).toBeNull();
            },
        );

        it.each(revokers)(
            '%s takes the same few primary round trips however many sessions there are',
            async (name, revoke) => {
                const user = await makeUser();
                const sessions = server.stores.session;
                const uuids: string[] = [];
                for (let i = 0; i < 15; i++) {
                    const web = await sessions.create(user.id);
                    const asset = await sessions.create(user.id, {
                        kind: 'asset',
                        parent_session_id: web.uuid,
                    });
                    uuids.push(web.uuid, asset.uuid);
                }
                const app = await sessions.getOrCreateApp(
                    user.id,
                    `app-${uuidv4()}`,
                );
                const appToken = await sessions.create(user.id, {
                    kind: 'access_token',
                    parent_session_id: app.uuid,
                });
                const appUuids = [app.uuid, appToken.uuid];

                const db = server.clients.db;
                const pread = vi.spyOn(db, 'pread');
                const write = vi.spyOn(db, 'write');
                let primaryQueries: string[];
                try {
                    await revoke(user);
                } finally {
                    primaryQueries = [
                        ...pread.mock.calls,
                        ...write.mock.calls,
                    ].map(([sql]) => String(sql));
                    pread.mockRestore();
                    write.mockRestore();
                }

                // List, select, update, re-seed.
                expect(
                    primaryQueries.filter((sql) => sql.includes('`sessions`')),
                ).toHaveLength(4);
                for (const uuid of uuids) {
                    expect(await sessions.getByUuid(uuid)).toBeNull();
                }
                for (const uuid of appUuids) {
                    const revoked = (await sessions.getByUuid(uuid)) === null;
                    // Only revokeAllSessions keeps app authorizations.
                    expect(revoked).toBe(name !== 'revokeAllSessions');
                }
            },
        );

        it.each(revokers)(
            '%s revokes an expired session and its live children',
            async (_name, revoke) => {
                const user = await makeUser();
                const sessions = server.stores.session;
                const now = Math.floor(Date.now() / 1000);
                const web = await sessions.create(user.id, {
                    expires_at: now - 1,
                });
                const child = await sessions.create(user.id, {
                    kind: 'access_token',
                    parent_session_id: web.uuid,
                    expires_at: now + 3600,
                });

                await revoke(user);

                const rows = await server.clients.db.read(
                    'SELECT `uuid`, `revoked_at` FROM `sessions` WHERE `uuid` IN (?, ?)',
                    [web.uuid, child.uuid],
                );
                expect(rows).toHaveLength(2);
                for (const row of rows) expect(row.revoked_at).not.toBeNull();
            },
        );

        it('a password reset leaves workers and standalone access tokens; a forced sign-out takes them', async () => {
            const user = await makeUser();
            const sessions = server.stores.session;
            const web = await sessions.create(user.id);
            const worker = await sessions.getOrCreateWorker(user.id, {
                appUid: null,
                workerName: `wk-${uuidv4()}`,
            });
            const token = await sessions.create(user.id, {
                kind: 'access_token',
            });

            await authService.revokeInteractiveSessionsForUserId(user.id);
            expect(await sessions.getByUuid(web.uuid)).toBeNull();
            expect(await sessions.getByUuid(worker.uuid)).toBeTruthy();
            expect(await sessions.getByUuid(token.uuid)).toBeTruthy();

            await authService.revokeAllSessionsForUserId(user.id);
            expect(await sessions.getByUuid(worker.uuid)).toBeNull();
            expect(await sessions.getByUuid(token.uuid)).toBeNull();
        });

        describe('revokeAllSessionsForUserIds', () => {
            /** A web session and an asset session under it. */
            const makeSessions = async (userId: number) => {
                const sessions = server.stores.session;
                const web = await sessions.create(userId);
                const asset = await sessions.create(userId, {
                    kind: 'asset',
                    parent_session_id: web.uuid,
                });
                return [web.uuid, asset.uuid] as string[];
            };

            const announced = (emit: { mock: { calls: unknown[][] } }) =>
                emit.mock.calls
                    .filter(([key]) => key === 'outer.auth.sessions.revoked')
                    .map(
                        ([, data]) =>
                            data as { user_id: number; session_uids: string[] },
                    );

            it('revokes every session of each user and announces each user once', async () => {
                const users = [
                    await makeUser(),
                    await makeUser(),
                    await makeUser(),
                ];
                const bystander = await makeUser();
                const kept = await makeSessions(bystander.id);
                const uuids = new Map<number, string[]>();
                for (const user of users) {
                    uuids.set(user.id, await makeSessions(user.id));
                }

                const db = server.clients.db;
                const pread = vi.spyOn(db, 'pread');
                const write = vi.spyOn(db, 'write');
                const cascades = vi.spyOn(
                    server.stores.session,
                    'revokeCascades',
                );
                const emit = vi.spyOn(server.clients.event, 'emit');
                let primaryQueries: string[];
                let cascadeCalls: number;
                let events: ReturnType<typeof announced>;
                try {
                    await authService.revokeAllSessionsForUserIds(
                        users.map((user) => user.id),
                    );
                } finally {
                    primaryQueries = [
                        ...pread.mock.calls,
                        ...write.mock.calls,
                    ].map(([sql]) => String(sql));
                    cascadeCalls = cascades.mock.calls.length;
                    events = announced(emit);
                    for (const spy of [pread, write, cascades, emit]) {
                        spy.mockRestore();
                    }
                }

                // List, select, update, re-seed: once for all three users.
                expect(
                    primaryQueries.filter((sql) => sql.includes('`sessions`')),
                ).toHaveLength(4);
                expect(cascadeCalls).toBe(1);
                expect(events).toHaveLength(users.length);
                for (const user of users) {
                    const event = events.find((e) => e.user_id === user.id);
                    expect(event?.session_uids.sort()).toEqual(
                        [...uuids.get(user.id)!].sort(),
                    );
                    for (const uuid of uuids.get(user.id)!) {
                        expect(
                            await server.stores.session.getByUuid(uuid),
                        ).toBeNull();
                    }
                }
                for (const uuid of kept) {
                    expect(
                        await server.stores.session.getByUuid(uuid),
                    ).toBeTruthy();
                }
            });

            it('reads and cascades once per 200 users', async () => {
                const first = await makeUser();
                const last = await makeUser();
                const uuids = [
                    ...(await makeSessions(first.id)),
                    ...(await makeSessions(last.id)),
                ];
                // Ids no user holds fill the first chunk and are skipped.
                const absent = Array.from(
                    { length: 199 },
                    (_, i) => 900_000_000 + i,
                );

                const reads = vi.spyOn(server.stores.session, 'getByUserIds');
                const cascades = vi.spyOn(
                    server.stores.session,
                    'revokeCascades',
                );
                let readSizes: number[];
                let cascadeCalls: number;
                try {
                    await authService.revokeAllSessionsForUserIds([
                        first.id,
                        ...absent,
                        last.id,
                        first.id,
                    ]);
                } finally {
                    readSizes = reads.mock.calls.map(([ids]) => ids.length);
                    cascadeCalls = cascades.mock.calls.length;
                    reads.mockRestore();
                    cascades.mockRestore();
                }

                expect(readSizes).toEqual([200, 1]);
                expect(cascadeCalls).toBe(2);
                for (const uuid of uuids) {
                    expect(
                        await server.stores.session.getByUuid(uuid),
                    ).toBeNull();
                }
            });

            it('does nothing for an empty list or ids no user holds', async () => {
                const db = server.clients.db;
                const pread = vi.spyOn(db, 'pread');
                const write = vi.spyOn(db, 'write');
                const emit = vi.spyOn(server.clients.event, 'emit');
                let emptyQueries: number;
                let writes: number;
                let events: number;
                try {
                    await authService.revokeAllSessionsForUserIds([]);
                    await authService.revokeAllSessionsForUserIds([0]);
                    emptyQueries = pread.mock.calls.length;
                    await authService.revokeAllSessionsForUserIds([
                        900_000_500, 900_000_501,
                    ]);
                } finally {
                    writes = write.mock.calls.length;
                    events = announced(emit).length;
                    for (const spy of [pread, write, emit]) spy.mockRestore();
                }

                expect(emptyQueries).toBe(0);
                expect(writes).toBe(0);
                expect(events).toBe(0);
            });

            it('revokes sessions the replica has not seen yet', async () => {
                const users = [await makeUser(), await makeUser()];
                const uuids: string[] = [];
                for (const user of users) {
                    uuids.push(...(await makeSessions(user.id)));
                }

                const db = server.clients.db;
                const original = db.read.bind(db);
                const read = vi
                    .spyOn(db, 'read')
                    .mockImplementation(
                        async (sql: string, params?: unknown[]) =>
                            sql.includes('FROM `sessions`')
                                ? []
                                : original(sql, params),
                    );
                // sqlite's `pread` goes through `read`; keep it on the primary.
                const pread = vi
                    .spyOn(db, 'pread')
                    .mockImplementation((sql: string, params?: unknown[]) =>
                        original(sql, params),
                    );
                try {
                    await authService.revokeAllSessionsForUserIds(
                        users.map((user) => user.id),
                    );
                } finally {
                    read.mockRestore();
                    pread.mockRestore();
                }

                for (const uuid of uuids) {
                    expect(
                        await server.stores.session.getByUuid(uuid),
                    ).toBeNull();
                }
            });
        });
    });

    describe('sessions that predate expires_at or went idle', () => {
        const DAY = 24 * 60 * 60;
        const nowS = () => Math.floor(Date.now() / 1000);

        /** Age a row in the database and drop its cached copy. */
        const age = async (
            uuid: string,
            fields: { expires_at: number | null; activeDaysAgo: number },
        ) => {
            const at = nowS() - fields.activeDaysAgo * DAY;
            await server.clients.db.write(
                'UPDATE `sessions` SET `expires_at` = ?, `last_activity` = ?, `created_at` = ? WHERE `uuid` = ?',
                [fields.expires_at, at, at, uuid],
            );
            await server.clients.redis.del(`sessions:v2:uuid:${uuid}`);
        };

        const makeTempUser = async () => {
            const username = `tmp-${Math.random().toString(36).slice(2, 10)}`;
            return server.stores.user.create({
                username,
                uuid: uuidv4(),
                password: null,
                email: null,
                free_storage: 100 * 1024 * 1024,
                requires_email_confirmation: false,
            });
        };

        const sessionUidOf = (token: string) =>
            (
                server.services.token.verify('auth', token) as {
                    session_uid: string;
                }
            ).session_uid;

        const webSession = async (
            user: Awaited<ReturnType<typeof makeUser>>,
        ) => {
            const { token, session } = await authService.createSessionToken(
                user,
                {},
            );
            return { token, uuid: (session as { uuid: string }).uuid };
        };

        it('ends a web session whose row has no expires_at and no activity within the store window', async () => {
            const user = await makeUser();
            const { token, uuid } = await webSession(user);
            await age(uuid, { expires_at: null, activeDaysAgo: 400 });
            expect(await authService.authenticate(token)).toEqual({
                reauth: { reason: 'session_expired', auth_id: user.uuid },
            });
        });

        it('ends a web session idle past the window although its expires_at is ahead', async () => {
            const user = await makeUser();
            const { token, uuid } = await webSession(user);
            await age(uuid, {
                expires_at: nowS() + 184 * DAY,
                activeDaysAgo: 181,
            });
            expect(await authService.authenticate(token)).toEqual({
                reauth: { reason: 'session_expired', auth_id: user.uuid },
            });

            const fresh = await webSession(user);
            await age(fresh.uuid, {
                expires_at: nowS() + 186 * DAY,
                activeDaysAgo: 179,
            });
            expect(
                (await authService.authenticate(fresh.token)).actor,
            ).toBeTruthy();
        });

        it('keeps a temp account signed in at 200 idle days, until the store window ends', async () => {
            const user = await makeTempUser();
            const { token, uuid } = await webSession(user);
            await age(uuid, {
                expires_at: nowS() + 165 * DAY,
                activeDaysAgo: 200,
            });
            expect(
                (await authService.authenticate(token)).actor?.user.uuid,
            ).toBe(user.uuid);

            await age(uuid, { expires_at: null, activeDaysAgo: 200 });
            expect((await authService.authenticate(token)).actor).toBeTruthy();

            await age(uuid, { expires_at: null, activeDaysAgo: 366 });
            expect(await authService.authenticate(token)).toEqual({
                reauth: { reason: 'session_expired', auth_id: user.uuid },
            });
        });

        it('keeps an access token minted without an expiry working however old its row', async () => {
            const user = await makeUser();
            const token = await authService.createAccessToken(
                { user } as Actor,
                [[FULL_API_ACCESS]],
            );
            await age(sessionUidOf(token), {
                expires_at: null,
                activeDaysAgo: 2000,
            });
            expect((await authService.authenticate(token)).actor).toBeTruthy();
        });

        it('ends a token minted under a sign-in that went idle', async () => {
            const user = await makeUser();
            const token = await authService.createAccessToken(
                { user } as Actor,
                [[`user:${user.uuid}:email:read`]],
            );
            const tokenRow = sessionUidOf(token);
            const parent = await webSession(user);
            await server.clients.db.write(
                'UPDATE `sessions` SET `parent_session_id` = ? WHERE `uuid` = ?',
                [parent.uuid, tokenRow],
            );
            await server.clients.redis.del(`sessions:v2:uuid:${tokenRow}`);
            expect((await authService.authenticate(token)).actor).toBeTruthy();

            await age(parent.uuid, {
                expires_at: nowS() + 184 * DAY,
                activeDaysAgo: 181,
            });
            expect(await authService.authenticate(token)).toEqual({
                reauth: { reason: 'session_expired' },
            });
        });

        it('ends an idle app session, and the next launch mints a fresh one', async () => {
            const user = await makeUser();
            const appUid = await makeDebugApp();
            const actor = makeActor({ user });
            const first = await authService.getUserAppToken(actor, appUid);
            expect((await authService.authenticate(first)).actor).toBeTruthy();

            await age(sessionUidOf(first), {
                expires_at: nowS() + 184 * DAY,
                activeDaysAgo: 181,
            });
            await server.clients.redis.del(
                `sessions:v2:app:${user.id}:${appUid}`,
            );
            expect(await authService.authenticate(first)).toEqual({
                reauth: { reason: 'session_expired' },
            });

            const second = await authService.getUserAppToken(actor, appUid);
            expect(sessionUidOf(second)).not.toBe(sessionUidOf(first));
            expect((await authService.authenticate(second)).actor).toBeTruthy();
        });

        it('leaves an idle session out of listSessions', async () => {
            const user = await makeUser();
            const idle = await webSession(user);
            const live = await webSession(user);
            await age(idle.uuid, {
                expires_at: nowS() + 184 * DAY,
                activeDaysAgo: 181,
            });
            const listed = (
                await authService.listSessions({ user } as Actor)
            ).map((row) => (row as { uuid: string }).uuid);
            expect(listed).toContain(live.uuid);
            expect(listed).not.toContain(idle.uuid);
        });

        describe('hosted-asset cookies', () => {
            const appUid = () => `app-${uuidv4()}`;

            const fullAccessToken = async (
                user: Awaited<ReturnType<typeof makeUser>>,
                options: { expiresIn?: string } = {},
            ) => {
                const token = await authService.createAccessToken(
                    { user } as Actor,
                    [[FULL_API_ACCESS]],
                    options,
                );
                const { actor } = await authService.authenticate(token);
                return { token, row: actor!.accessToken!.sessionUid! };
            };

            const privateCookie = (
                user: { uuid: string },
                sessionUuid: string,
            ) =>
                authService.createHostedAssetToken('private', {
                    appUid: appUid(),
                    userUid: user.uuid,
                    sessionUuid,
                });

            it('a private cookie minted from a full-access token ends when the token is revoked', async () => {
                const user = await makeUser();
                const { token, row } = await fullAccessToken(user);
                const cookie = await privateCookie(user, row);
                await authService.verifyHostedAssetToken('private', cookie);

                await authService.revokeAccessToken({ user } as Actor, token);
                await expect(
                    authService.verifyHostedAssetToken('private', cookie),
                ).rejects.toMatchObject({
                    statusCode: 401,
                    legacyCode: 'session_required',
                });
            });

            it('a private cookie minted from a full-access token ends when the token expires', async () => {
                const user = await makeUser();
                const { row } = await fullAccessToken(user, {
                    expiresIn: '1h',
                });
                const cookie = await privateCookie(user, row);
                await authService.verifyHostedAssetToken('private', cookie);

                await age(row, { expires_at: nowS() - 1, activeDaysAgo: 0 });
                await expect(
                    authService.verifyHostedAssetToken('private', cookie),
                ).rejects.toMatchObject({ statusCode: 401 });
            });

            it('a private cookie minted from a token ends with the sign-in the token hangs off', async () => {
                const user = await makeUser();
                const { row } = await fullAccessToken(user);
                const parent = await webSession(user);
                await server.clients.db.write(
                    'UPDATE `sessions` SET `parent_session_id` = ? WHERE `uuid` = ?',
                    [parent.uuid, row],
                );
                await server.clients.redis.del(`sessions:v2:uuid:${row}`);
                const cookie = await privateCookie(user, row);
                await authService.verifyHostedAssetToken('private', cookie);

                await age(parent.uuid, {
                    expires_at: nowS() - 1,
                    activeDaysAgo: 0,
                });
                await expect(
                    authService.verifyHostedAssetToken('private', cookie),
                ).rejects.toMatchObject({ statusCode: 401 });
            });

            it('refuses a private cookie that names no session', async () => {
                const user = await makeUser();
                const app = appUid();
                const unbound = server.services.token.sign('hosted-asset', {
                    kind: 'private',
                    version: '2',
                    user_uid: user.uuid,
                    app_uid: app,
                });
                await expect(
                    authService.verifyHostedAssetToken('private', unbound, {
                        appUid: app,
                    }),
                ).rejects.toMatchObject({
                    statusCode: 401,
                    legacyCode: 'session_required',
                });
                await expect(
                    authService.createHostedAssetToken('private', {
                        appUid: app,
                        userUid: user.uuid,
                    }),
                ).rejects.toMatchObject({ statusCode: 401 });
            });

            it('signs both kinds to expire with the cookie and the asset window', async () => {
                const user = await makeUser();
                const { uuid } = await webSession(user);
                const lifetime = 7 * DAY;
                expect(authService.getHostedAssetCookieOptions().maxAge).toBe(
                    lifetime * 1000,
                );
                for (const kind of ['private', 'public'] as const) {
                    const cookie = await authService.createHostedAssetToken(
                        kind,
                        {
                            appUid: appUid(),
                            userUid: user.uuid,
                            sessionUuid: uuid,
                        },
                    );
                    const { iat, exp } = jwt.decode(cookie) as {
                        iat: number;
                        exp?: number;
                    };
                    expect(exp! - iat, kind).toBe(lifetime);
                }
            });

            it('refuses a public cookie past its signed expiry while its sign-in lives on', async () => {
                const user = await makeUser();
                const { uuid } = await webSession(user);
                const cookie = await authService.createHostedAssetToken(
                    'public',
                    { appUid: appUid(), userUid: user.uuid, sessionUuid: uuid },
                );
                vi.useFakeTimers({ toFake: ['Date'] });
                try {
                    vi.setSystemTime(Date.now() + 8 * DAY * 1000);
                    expect(
                        await server.stores.session.getByUuid(uuid),
                    ).toBeTruthy();
                    await expect(
                        authService.verifyHostedAssetToken('public', cookie),
                    ).rejects.toThrow();
                } finally {
                    vi.useRealTimers();
                }
            });

            it('a private cookie minted from a sign-in reads only its own row', async () => {
                const user = await makeUser();
                const { uuid } = await webSession(user);
                const cookie = await privateCookie(user, uuid);
                await authService.verifyHostedAssetToken('private', cookie);

                const reads = vi.spyOn(server.stores.session, 'getByUuid');
                try {
                    await authService.verifyHostedAssetToken('private', cookie);
                    expect(reads).toHaveBeenCalledTimes(1);
                } finally {
                    reads.mockRestore();
                }
            });

            it.each([
                ['ends', 'an account that can sign back in', makeUser, true],
                ['keeps', 'a temp account', makeTempUser, false],
            ] as const)(
                'a public cookie %s when the sign-in of %s goes idle',
                async (_verb, _who, make, ends) => {
                    const user = await make();
                    const { uuid } = await webSession(user);
                    const cookie = await authService.createHostedAssetToken(
                        'public',
                        {
                            appUid: appUid(),
                            userUid: user.uuid,
                            sessionUuid: uuid,
                        },
                    );
                    await age(uuid, {
                        expires_at: nowS() + 184 * DAY,
                        activeDaysAgo: 181,
                    });
                    const verifying = authService.verifyHostedAssetToken(
                        'public',
                        cookie,
                    );
                    if (ends) {
                        await expect(verifying).rejects.toMatchObject({
                            statusCode: 401,
                        });
                    } else {
                        await expect(verifying).resolves.toMatchObject({
                            userUid: user.uuid,
                        });
                    }
                },
            );
        });
    });

    describe('purgeEndedSessions', () => {
        const DAY = 24 * 60 * 60;

        const makeSession = async (
            userId: number,
            kind: string,
            column?: 'revoked_at' | 'expires_at',
            daysAgo?: number,
        ) => {
            const { uuid } = await server.stores.session.create(userId, {
                kind,
            });
            if (column) {
                await server.clients.db.write(
                    `UPDATE \`sessions\` SET \`${column}\` = ? WHERE \`uuid\` = ?`,
                    [Math.floor(Date.now() / 1000) - daysAgo! * DAY, uuid],
                );
            }
            return uuid as string;
        };

        const exists = async (uuid: string) => {
            const rows = await server.clients.db.read(
                'SELECT 1 FROM `sessions` WHERE `uuid` = ? LIMIT 1',
                [uuid],
            );
            return rows.length > 0;
        };

        const idOf = async (uuid: string) => {
            const [row] = await server.clients.db.read(
                'SELECT `id` FROM `sessions` WHERE `uuid` = ?',
                [uuid],
            );
            return Number(row.id);
        };

        it('deletes rows ended past their retention and keeps the rest', async () => {
            const user = await makeUser();
            const id = user.id;
            const oldRevoked = await makeSession(id, 'asset', 'revoked_at', 31);
            const oldExpired = await makeSession(id, 'asset', 'expires_at', 31);
            const recentRevoked = await makeSession(
                id,
                'asset',
                'revoked_at',
                29,
            );
            const recentExpired = await makeSession(
                id,
                'asset',
                'expires_at',
                29,
            );
            const webMonthOld = await makeSession(id, 'web', 'revoked_at', 31);
            const webYearOld = await makeSession(id, 'web', 'revoked_at', 366);
            const live = await makeSession(id, 'web');

            expect(
                await authService.purgeEndedSessions(testJobContext()),
            ).toBeGreaterThanOrEqual(3);

            expect(await exists(oldRevoked)).toBe(false);
            expect(await exists(oldExpired)).toBe(false);
            expect(await exists(webYearOld)).toBe(false);
            expect(await exists(recentRevoked)).toBe(true);
            expect(await exists(recentExpired)).toBe(true);
            expect(await exists(webMonthOld)).toBe(true);
            expect(await exists(live)).toBe(true);
        });

        it('starts from the saved cursor and clears it once the walk is done', async () => {
            const user = await makeUser();
            const below = await makeSession(user.id, 'asset', 'revoked_at', 31);
            const above = await makeSession(user.id, 'asset', 'revoked_at', 31);
            const ctx = testJobContext({ afterId: await idOf(below) });

            expect(
                await authService.purgeEndedSessions(ctx),
            ).toBeGreaterThanOrEqual(1);
            expect(await exists(below)).toBe(true);
            expect(await exists(above)).toBe(false);
            expect(ctx.saved).toEqual([null]);
        });

        it('clears its own checkpoints once a walk completes, so the next run starts at zero', async () => {
            const SPAN = 5000;
            vi.spyOn(server.stores.session, 'maxId').mockResolvedValue(
                SPAN * 11,
            );
            const ranges: number[] = [];
            const purge = vi
                .spyOn(server.stores.session, 'purgeEndedInRange')
                .mockImplementation(async (afterId: number) => {
                    ranges.push(afterId);
                    return 0;
                });
            try {
                const first = testJobContext();
                await authService.purgeEndedSessions(first);
                expect(ranges).toHaveLength(11);
                // Checkpointed at ten ranges, then cleared at the end.
                expect(first.saved).toEqual([{ afterId: SPAN * 10 }, null]);

                ranges.length = 0;
                await authService.purgeEndedSessions(
                    testJobContext(first.saved.at(-1)),
                );
                expect(ranges[0]).toBe(0);
                expect(ranges).toHaveLength(11);
            } finally {
                purge.mockRestore();
                vi.restoreAllMocks();
            }
        });

        it('stops between ranges once aborted, and the next run resumes at the saved cursor', async () => {
            const SPAN = 5000;
            vi.spyOn(server.stores.session, 'maxId').mockResolvedValue(
                SPAN * 30,
            );
            const ranges: number[] = [];
            const first = testJobContext();
            const purge = vi
                .spyOn(server.stores.session, 'purgeEndedInRange')
                .mockImplementation(async (afterId: number) => {
                    ranges.push(afterId);
                    // Aborted mid-walk, as a lost lease or a shutdown would.
                    if (ranges.length === 12) first.abort();
                    return 0;
                });
            try {
                await authService.purgeEndedSessions(first);
                expect(ranges).toHaveLength(12);
                // Saved every 10 ranges, and where it stopped.
                expect(first.saved).toEqual([
                    { afterId: SPAN * 10 },
                    { afterId: SPAN * 12 },
                ]);

                ranges.length = 0;
                const next = testJobContext(first.saved.at(-1));
                await authService.purgeEndedSessions(next);
                expect(ranges[0]).toBe(SPAN * 12);
                expect(ranges.at(-1)).toBe(SPAN * 29);
                expect(next.saved.at(-1)).toBeNull();
            } finally {
                purge.mockRestore();
                vi.restoreAllMocks();
            }
        });
    });
});

// -- Origin alias groups ----------------------------------------------

describe('AuthService.appUidFromOrigin — aliased hosts', () => {
    let server: PuterServer;
    let authService: AuthService;

    beforeAll(async () => {
        server = await setupTestServer({
            app_origin_aliases: [
                ['beta.example.com', 'ALPHA.example.com', ' beta.example.com '],
                // Malformed entries must be skipped, not brick resolution.
                'not-a-group',
                [],
                [42, '   '],
            ],
        } as never);
        authService = server.services.auth as unknown as AuthService;
    }, 60_000);

    afterAll(async () => {
        await server?.shutdown();
    }, 60_000);

    it('collapses every member of a group onto one app uid', async () => {
        const alpha = await authService.appUidFromOrigin(
            'https://alpha.example.com',
        );
        const beta = await authService.appUidFromOrigin(
            'https://beta.example.com',
        );
        // Case-insensitively too — config is normalized on read.
        const shouty = await authService.appUidFromOrigin(
            'https://BETA.example.com',
        );
        // Regression: the canonical member must land on the same uid as the
        // aliases that redirect onto it, so the alias origin has to be
        // normalized exactly the way a bare origin is.
        expect(beta).toBe(alpha);
        expect(shouty).toBe(alpha);
    });

    it('leaves hosts outside every group on their own uid', async () => {
        const grouped = await authService.appUidFromOrigin(
            'https://alpha.example.com',
        );
        const ungrouped = await authService.appUidFromOrigin(
            'https://gamma.example.com',
        );
        expect(ungrouped).not.toBe(grouped);
    });

    it('keeps distinct ports distinct — the group names bare hosts', async () => {
        // `alpha.example.com:8080` is not a group member, so it canonicalizes
        // on its hostname instead and keeps the port in the resolved uid.
        const withPort = await authService.appUidFromOrigin(
            'https://alpha.example.com:8080',
        );
        const withoutPort = await authService.appUidFromOrigin(
            'https://alpha.example.com',
        );
        expect(withPort).not.toBe(withoutPort);
    });

    it('appUidsFromOrigins collapses an alias group onto one uid, batched', async () => {
        const alphaOrigin = 'https://alpha.example.com';
        const betaOrigin = 'https://beta.example.com';
        const ungroupedOrigin = 'https://gamma.example.com';

        const result = await authService.appUidsFromOrigins([
            alphaOrigin,
            betaOrigin,
            ungroupedOrigin,
        ]);
        expect(result.get(betaOrigin)).toBe(result.get(alphaOrigin));
        expect(result.get(ungroupedOrigin)).not.toBe(result.get(alphaOrigin));
        expect(result.get(alphaOrigin)).toBe(
            await authService.appUidFromOrigin(alphaOrigin),
        );
    });
});

describe('AuthService.canonicalizeOrigin — hosting domains', () => {
    let server: PuterServer;
    let authService: AuthService;

    beforeAll(async () => {
        server = await setupTestServer({
            protocol: 'http',
            static_hosting_domain: 'site.hosted.localhost:4100',
            private_app_hosting_domain: 'app.hosted.localhost',
        } as never);
        authService = server.services.auth as unknown as AuthService;
    }, 60_000);

    afterAll(async () => {
        await server?.shutdown();
    }, 60_000);

    it('moves a hosted origin onto the first configured domain, port kept', () => {
        expect(
            authService.canonicalizeOrigin('https://demo.app.hosted.localhost'),
        ).toBe('http://demo.site.hosted.localhost:4100');
        expect(
            authService.canonicalizeOrigin(
                'http://demo.site.hosted.localhost:4100',
            ),
        ).toBe('http://demo.site.hosted.localhost:4100');
    });

    it('keeps only the first label of a multi-label subdomain', () => {
        expect(
            authService.canonicalizeOrigin('https://a.b.app.hosted.localhost'),
        ).toBe('http://a.site.hosted.localhost:4100');
    });

    it('leaves a hosting domain apex as it is', () => {
        expect(
            authService.canonicalizeOrigin('https://app.hosted.localhost'),
        ).toBe('https://app.hosted.localhost');
    });
});

describe('AuthService.subdomainOwnerIdFromOrigin — edge cases', () => {
    let server: PuterServer;
    let authService: AuthService;

    beforeAll(async () => {
        server = await setupTestServer();
        authService = server.services.auth as unknown as AuthService;
    }, 60_000);

    afterAll(async () => {
        await server?.shutdown();
    }, 60_000);

    it('returns null for an unparseable origin', async () => {
        expect(await authService.subdomainOwnerIdFromOrigin('nope')).toBeNull();
    });

    it('returns null for the hosting domain apex itself', async () => {
        expect(
            await authService.subdomainOwnerIdFromOrigin(
                'https://site.puter.localhost',
            ),
        ).toBeNull();
    });

    it('returns null for an origin outside every hosting domain', async () => {
        expect(
            await authService.subdomainOwnerIdFromOrigin(
                'https://elsewhere.example.com',
            ),
        ).toBeNull();
    });

    it('returns null for an unregistered subdomain under a hosting domain', async () => {
        expect(
            await authService.subdomainOwnerIdFromOrigin(
                `https://never-made-${uuidv4()}.site.puter.localhost`,
            ),
        ).toBeNull();
    });
});
