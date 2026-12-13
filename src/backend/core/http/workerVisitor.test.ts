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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../actor.js';
import type { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import {
    WORKER_VISITOR_HEADER,
    WORKER_VISITOR_USER_HEADER,
    attributableVisitorUser,
    signWorkerVisitor,
    signWorkerVisitorUser,
    workerVisitorOf,
    workerVisitorUserOf,
} from './workerVisitor.js';

const SECRET = 'visitor-secret';
const later = () => Math.floor(Date.now() / 1000) + 600;
const req = (value: unknown) => ({
    headers: { [WORKER_VISITOR_HEADER]: value } as Record<string, string>,
});

describe('workerVisitorOf', () => {
    it('returns the visitor from a header signed with the secret', () => {
        const header = signWorkerVisitor(SECRET, 'visitor-0001', later());
        expect(workerVisitorOf(req(header), SECRET)).toBe('visitor-0001');
    });

    it('returns null without a request or a header', () => {
        expect(workerVisitorOf(undefined, SECRET)).toBeNull();
        expect(workerVisitorOf({ headers: {} }, SECRET)).toBeNull();
        expect(workerVisitorOf({}, SECRET)).toBeNull();
    });

    it('rejects a header signed with another secret', () => {
        const header = signWorkerVisitor('other', 'visitor-0001', later());
        expect(workerVisitorOf(req(header), SECRET)).toBeNull();
    });

    it('rejects a header whose visitor or expiry was changed', () => {
        const expiresAt = later();
        const [, , signature] = signWorkerVisitor(
            SECRET,
            'visitor-0001',
            expiresAt,
        ).split('.');
        expect(
            workerVisitorOf(
                req(`visitor-0002.${expiresAt}.${signature}`),
                SECRET,
            ),
        ).toBeNull();
        expect(
            workerVisitorOf(
                req(`visitor-0001.${expiresAt + 60}.${signature}`),
                SECRET,
            ),
        ).toBeNull();
    });

    it('rejects an expired header', () => {
        const past = Math.floor(Date.now() / 1000) - 1;
        const header = signWorkerVisitor(SECRET, 'visitor-0001', past);
        expect(workerVisitorOf(req(header), SECRET)).toBeNull();
    });

    it.each([
        ['no signature', 'visitor-0001.123'],
        ['extra parts', 'visitor-0001.123.sig.more'],
        ['a visitor with other characters', 'visitor:0001.123.sig'],
        ['a visitor that is too short', 'short.123.sig'],
        ['a repeated header', ['a', 'b']],
        ['a signature of the wrong length', `visitor-0001.${later()}.sig`],
        [
            'more characters than a signed header has',
            `visitor-0001.${later()}.${'a'.repeat(4096)}`,
        ],
    ])('rejects a header with %s', (_name, value) => {
        expect(workerVisitorOf(req(value), SECRET)).toBeNull();
    });
});

describe('workerVisitorUserOf', () => {
    const VISITOR = 'visitor-0001';
    let n = 0;
    const freshToken = () => `head.body-${n++}.sig`;
    const userReq = (value: unknown) => ({
        headers: { [WORKER_VISITOR_USER_HEADER]: value } as Record<
            string,
            string
        >,
    });
    const resolver = (user: string | null = 'user-1') =>
        vi.fn(async (_token: string) => user);

    it('resolves the token the visitor presented', async () => {
        const token = freshToken();
        const resolve = resolver();
        const header = signWorkerVisitorUser(SECRET, VISITOR, later(), token);
        expect(
            await workerVisitorUserOf(
                userReq(header),
                SECRET,
                VISITOR,
                resolve,
            ),
        ).toBe('user-1');
        expect(resolve).toHaveBeenCalledWith(token);
    });

    it('resolves a token once across requests, a refused one included', async () => {
        for (const user of ['user-1', null]) {
            const resolve = resolver(user);
            const header = signWorkerVisitorUser(
                SECRET,
                VISITOR,
                later(),
                freshToken(),
            );
            for (let i = 0; i < 3; i++) {
                expect(
                    await workerVisitorUserOf(
                        userReq(header),
                        SECRET,
                        VISITOR,
                        resolve,
                    ),
                ).toBe(user);
            }
            expect(resolve).toHaveBeenCalledTimes(1);
        }
    });

    it('resolves again after the resolver fails', async () => {
        const header = signWorkerVisitorUser(
            SECRET,
            VISITOR,
            later(),
            freshToken(),
        );
        const failing = vi.fn(async () => {
            throw new Error('down');
        });
        expect(
            await workerVisitorUserOf(
                userReq(header),
                SECRET,
                VISITOR,
                failing,
            ),
        ).toBeNull();
        expect(
            await workerVisitorUserOf(
                userReq(header),
                SECRET,
                VISITOR,
                resolver(),
            ),
        ).toBe('user-1');
    });

    it.each([
        ['no header', () => undefined],
        [
            'a header signed with another secret',
            (token: string) =>
                signWorkerVisitorUser('other', VISITOR, later(), token),
        ],
        [
            'a header signed for another visitor',
            (token: string) =>
                signWorkerVisitorUser(SECRET, 'visitor-0002', later(), token),
        ],
        [
            'an expired header',
            (token: string) => signWorkerVisitorUser(SECRET, VISITOR, 1, token),
        ],
        [
            'a token other than the signed one',
            (token: string) =>
                signWorkerVisitorUser(SECRET, VISITOR, later(), token).replace(
                    token,
                    'another.token.here',
                ),
        ],
        [
            'a token that is not three parts',
            () => signWorkerVisitorUser(SECRET, VISITOR, later(), 'opaque'),
        ],
        [
            'a token longer than a header holds',
            () =>
                signWorkerVisitorUser(
                    SECRET,
                    VISITOR,
                    later(),
                    `a.b.${'c'.repeat(4096)}`,
                ),
        ],
    ])('does not resolve with %s', async (_name, build) => {
        const resolve = resolver();
        expect(
            await workerVisitorUserOf(
                userReq(build(freshToken())),
                SECRET,
                VISITOR,
                resolve,
            ),
        ).toBeNull();
        expect(resolve).not.toHaveBeenCalled();
    });
});

describe('attributableVisitorUser', () => {
    const account = {
        uuid: 'user-1',
        hasPassword: true,
        email: 'a@example.com',
        email_confirmed: true,
        suspended: false,
    };

    it('names a confirmed account', () => {
        expect(attributableVisitorUser(account)).toBe('user-1');
    });

    it.each([
        ['no user', null],
        [
            'a temporary account',
            { ...account, hasPassword: false, email: null },
        ],
        ['an unconfirmed email', { ...account, email_confirmed: false }],
        ['a suspended account', { ...account, suspended: true }],
        ['no uuid', { ...account, uuid: undefined }],
    ])('names nobody for %s', (_name, user) => {
        expect(attributableVisitorUser(user)).toBeNull();
    });
});

describe('attributableVisitorUser with authenticated tokens', () => {
    let server: PuterServer;
    beforeAll(async () => {
        server = await setupTestServer();
    });
    afterAll(async () => {
        await server?.shutdown();
    });

    const makeUser = async (fields: Record<string, unknown> = {}) => {
        const username = `wv-${Math.random().toString(36).slice(2, 10)}`;
        return await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: 'hash',
            email: `${username}@test.local`,
            email_confirmed: true,
            ...fields,
        });
    };
    const userOf = async (token: string) =>
        attributableVisitorUser(
            (await server.services.auth.authenticateFromToken(token))?.user,
        );

    it('names the user behind a session token and a scoped access token', async () => {
        const user = await makeUser();
        const { auth } = server.services;
        const { token } = await auth.createSessionToken(user, {});
        expect(await userOf(token)).toBe(user.uuid);
        const scoped = await auth.createAccessToken(
            {
                user: { id: user.id, uuid: user.uuid, username: user.username },
            } as Actor,
            [[`user:${user.uuid}:email:read`]],
        );
        expect(await userOf(scoped)).toBe(user.uuid);
    });

    it('names nobody for a temporary account or a token that does not authenticate', async () => {
        const temporary = await makeUser({ password: null, email: null });
        const { token } = await server.services.auth.createSessionToken(
            temporary,
            {},
        );
        expect(await userOf(token)).toBeNull();
        expect(await userOf('not.a.token')).toBeNull();
    });
});
