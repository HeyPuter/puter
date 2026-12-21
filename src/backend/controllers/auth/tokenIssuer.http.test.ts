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

import { v4 as uuidv4 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeActor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import type { UserRow } from '../../stores/user/UserStore.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
} from '../../testUtil.js';

describe('tokens a session issues', () => {
    let env: PuterTestEnv;

    beforeAll(async () => {
        env = await setupPuterTestEnv();
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const newUser = async (patch: Record<string, unknown> = {}) => {
        const name = `iss_${uuidv4().slice(0, 8)}`;
        const creds = await createTestUser(env.server, {
            username: name,
            password: 'issuer-password-1',
        });
        const row = (await env.server.stores.user.getByUsername(name))!;
        if (Object.keys(patch).length > 0) {
            await env.server.stores.user.update(row.id, patch);
        }
        const user = (await env.server.stores.user.getById(row.id, {
            force: true,
        })) as UserRow;
        return { creds, user };
    };

    const post = (path: string, token: string, body: unknown) =>
        fetch(new URL(path, env.apiOrigin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
        });

    const issue = async (token: string) => {
        const access = await post('/auth/create-access-token', token, {
            permissions: ['service:foo:ii:read'],
        });
        const app = await post('/auth/get-user-app-token', token, {
            origin: `https://issuer-${uuidv4().slice(0, 8)}.test`,
        });
        return {
            access: { status: access.status, body: await access.json() },
            app: { status: app.status, body: await app.json() },
        };
    };

    describe('account state gates', () => {
        it('refuses an account that still has to replace its password', async () => {
            const { creds } = await newUser({ requires_password_change: 1 });
            const { access, app } = await issue(creds.token);
            expect(access.status).toBe(403);
            expect(access.body).toMatchObject({
                code: 'password_change_required',
            });
            expect(app.status).toBe(403);
            expect(app.body).toMatchObject({
                code: 'password_change_required',
            });
        });

        it('refuses an unconfirmed account that owes a confirmation', async () => {
            const { creds } = await newUser({
                email: 'owes@issuer.test',
                email_confirmed: 0,
                requires_email_confirmation: 1,
            });
            const { access, app } = await issue(creds.token);
            expect(access.status).toBe(403);
            expect(access.body).toMatchObject({
                code: 'email_confirmation_required',
            });
            expect(app.status).toBe(403);
        });

        // A seat that replaced its temporary password, provisioned with no
        // code sent, and one confirmed before its provider ever vouched:
        // neither gate covers them, so tokens are issued.
        it('issues for an unconfirmed account owing no confirmation', async () => {
            const { creds } = await newUser({
                email: 'quiet@issuer.test',
                email_confirmed: 0,
                requires_email_confirmation: 0,
            });
            const { access, app } = await issue(creds.token);
            expect(access.status).toBe(200);
            expect(app.status).toBe(200);
        });

        it('issues for a confirmed account with no provider link', async () => {
            const { creds } = await newUser({
                email: 'linkless@issuer.test',
                email_confirmed: 1,
            });
            const { access, app } = await issue(creds.token);
            expect(access.status).toBe(200);
            expect(app.status).toBe(200);
        });
    });

    describe('issuing session ended while the token was written', () => {
        const webSession = async (user: UserRow) => {
            const { session } =
                await env.server.services.auth.createSessionToken(user, {});
            return String(session.uuid);
        };

        const actorOn = (user: UserRow, sessionUid: string) =>
            makeActor({ user, session: { uid: sessionUid, kind: 'web' } });

        // Revoked as the row goes in, the way a sign-out that listed the
        // user's sessions a moment earlier leaves it.
        const revokeOnCreate = (
            method: 'create' | 'getOrCreateApp' | 'getOrCreateWorker',
            sessionUid: string,
        ) => {
            const store = env.server.stores.session;
            const original = store[method].bind(store) as (
                ...args: unknown[]
            ) => Promise<unknown>;
            vi.spyOn(store, method).mockImplementation(
                async (...args: unknown[]) => {
                    if (method !== 'create') {
                        const opts = args[method === 'getOrCreateApp' ? 2 : 1] as {
                            onCreate?: (row: unknown) => Promise<void>;
                        };
                        const onCreate = opts.onCreate;
                        opts.onCreate = async (row) => {
                            await env.server.services.auth.revokeSession(
                                sessionUid,
                            );
                            await onCreate?.(row);
                        };
                        return original(...args);
                    }
                    const row = await original(...args);
                    await env.server.services.auth.revokeSession(sessionUid);
                    return row;
                },
            );
        };

        const liveRowsOfKind = async (userId: number, kind: string) => {
            const rows = (await env.server.stores.session.getByUserIds(
                [userId],
                { primary: true },
            )) as Array<{ kind: string }>;
            return rows.filter((row) => row.kind === kind);
        };

        it('revokes an access token whose issuing session ended', async () => {
            const { user } = await newUser();
            const sessionUid = await webSession(user);
            const before = await liveRowsOfKind(user.id, 'access_token');
            revokeOnCreate('create', sessionUid);
            const actor = actorOn(user, sessionUid);
            await expect(
                runWithContext({ actor }, () =>
                    env.server.services.auth.createAccessToken(actor, [
                        ['service:foo:ii:read'],
                    ]),
                ),
            ).rejects.toMatchObject({ statusCode: 401 });
            expect(await liveRowsOfKind(user.id, 'access_token')).toHaveLength(
                before.length,
            );
        });

        it('revokes an app session whose issuing session ended', async () => {
            const { user } = await newUser();
            const sessionUid = await webSession(user);
            const name = `iss-${uuidv4().slice(0, 8)}`;
            const app = await env.server.stores.app.create(
                {
                    name,
                    title: 'Issuer test',
                    index_url: `https://${name}.example.test/index.html`,
                },
                { ownerUserId: user.id },
            );
            revokeOnCreate('getOrCreateApp', sessionUid);
            const actor = actorOn(user, sessionUid);
            await expect(
                runWithContext({ actor }, () =>
                    env.server.services.auth.getUserAppToken(
                        actor,
                        String(app.uid),
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 401 });
            expect(await liveRowsOfKind(user.id, 'app')).toHaveLength(0);
        });

        it('revokes a worker session whose issuing session ended', async () => {
            const { user } = await newUser();
            const sessionUid = await webSession(user);
            const before = await liveRowsOfKind(user.id, 'worker');
            revokeOnCreate('getOrCreateWorker', sessionUid);
            const actor = actorOn(user, sessionUid);
            await expect(
                env.server.services.auth.createWorkerSessionToken(
                    actor,
                    user,
                    `iss-worker-${uuidv4().slice(0, 8)}`,
                ),
            ).rejects.toMatchObject({ statusCode: 401 });
            expect(await liveRowsOfKind(user.id, 'worker')).toHaveLength(
                before.length,
            );
        });

        it('checks the issuer once on insert and not when the row is reused', async () => {
            const { user } = await newUser();
            const sessionUid = await webSession(user);
            const workerName = `iss-worker-${uuidv4().slice(0, 8)}`;
            const actor = actorOn(user, sessionUid);
            const reads = vi.spyOn(env.server.stores.session, 'getByUuidAny');
            await env.server.services.auth.createWorkerSessionToken(
                actor,
                user,
                workerName,
            );
            const onInsert = reads.mock.calls.filter(
                ([uuid, opts]) => uuid === sessionUid && opts?.primary,
            ).length;
            expect(onInsert).toBe(1);
            await env.server.services.auth.createWorkerSessionToken(
                actor,
                user,
                workerName,
            );
            expect(
                reads.mock.calls.filter(
                    ([uuid, opts]) => uuid === sessionUid && opts?.primary,
                ),
            ).toHaveLength(1);
        });
    });
});
