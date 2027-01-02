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

import { installSeatStub } from '../testFixtures/seatStub.js';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { configContainer } from '../exports.js';
import { PuterServer } from '../server.js';
import { setupTestServer } from '../testUtil.js';
import type { IConfig } from '../types.js';
import type { UserRow } from '../stores/user/UserStore.js';
import {
    buildUserDetails,
    isTemporaryAccount,
    passwordTag,
    scrubSensitive,
    withoutSecrets,
} from './userDetails.js';
import { generateDefaultFsentries } from './userProvisioning.js';

let server: PuterServer;

beforeAll(async () => {
    server = await setupTestServer({
        feature_flags: { create_shortcut: 'yes', payment_bypass: true },
    } as never);
});

afterAll(async () => {
    await server?.shutdown();
});

const deps = () => ({
    config: configContainer as IConfig,
    clients: server.clients,
    stores: server.stores,
    services: server.services,
});

const makeUser = async () => {
    const username = `ud_${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: 'hashed',
        email: `${username}@test.local`,
        phone: '+15550100',
    });
    await generateDefaultFsentries(
        server.clients.db,
        server.stores.user,
        created,
    );
    return (await server.stores.user.getById(created.id, { force: true }))!;
};

describe('buildUserDetails', () => {
    it('builds the desktop payload for a user actor', async () => {
        const user = await makeUser();
        const details = await buildUserDetails(user, deps(), {
            isUser: true,
        });

        expect(details).toMatchObject({
            username: user.username,
            uuid: user.uuid,
            email: user.email,
            unconfirmed_email: user.email,
            is_temp: false,
            oidc_only: false,
            feature_flags: { create_shortcut: true },
        });
        expect(details).not.toHaveProperty('phone');
        expect(details.feature_flags).not.toHaveProperty('payment_bypass');
        expect(details.directories).toMatchObject({
            [`/${user.username}/Desktop`]: user.desktop_uuid,
            [`/${user.username}/Trash`]: user.trash_uuid,
        });
    });

    it('leaves out taskbar items saved on the account', async () => {
        const user = {
            ...(await makeUser()),
            taskbar_items: JSON.stringify([{ type: 'app', name: 'editor' }]),
        };
        const details = await buildUserDetails(user, deps(), {
            isUser: true,
        });
        expect(details).not.toHaveProperty('taskbar_items');
    });

    it('names the last digits of a number the account has to prove again', async () => {
        const user = await makeUser();
        expect(
            (await buildUserDetails(user, deps(), { isUser: true }))
                .phone_on_file,
        ).toBeNull();
        const gated = { ...user, requires_phone_verification: true };
        expect(
            (await buildUserDetails(gated, deps(), { isUser: true }))
                .phone_on_file,
        ).toBe('00');
        expect(
            (await buildUserDetails(gated, deps(), { isUser: false }))
                .phone_on_file,
        ).toBeNull();
    });

    it('leaves the desktop-only parts out for an app actor', async () => {
        const user = await makeUser();
        const details = await buildUserDetails(user, deps(), {
            isUser: false,
        });
        expect(details).not.toHaveProperty('directories');
        expect(details.email_notifications).toBeUndefined();
        expect(details.card_fallback_available).toBe(false);
    });

    it('reports notification emails off for an account that unsubscribed', async () => {
        const user = await makeUser();
        expect(
            (await buildUserDetails(user, deps(), { isUser: true }))
                .email_notifications,
        ).toBe(true);
        const unsubscribed = { ...user, unsubscribed: 1 } as UserRow;
        expect(
            (await buildUserDetails(unsubscribed, deps(), { isUser: true }))
                .email_notifications,
        ).toBe(false);
    });
});

describe('buildUserDetails lookups', () => {
    /** A dependency answer that records when it was asked and answered. */
    const timed = <T>(
        events: string[],
        label: string,
        ms: number,
        answer: () => T,
    ) =>
        new Promise<T>((resolve, reject) => {
            events.push(`${label}:start`);
            setTimeout(() => {
                events.push(`${label}:end`);
                try {
                    resolve(answer());
                } catch (error) {
                    reject(error);
                }
            }, ms);
        });

    const tailKeys = (details: Record<string, unknown>) => {
        const keys = Object.keys(details);
        return keys.slice(keys.indexOf('metadata') + 1);
    };

    it('reads the linked provider and seat together, listed in a fixed order', async () => {
        const user = {
            ...(await makeUser()),
            password: null,
            last_activity_ts: '2026-01-02 03:04:05',
        };
        const events: string[] = [];
        const d = deps();
        const details = await buildUserDetails(
            user,
            {
                ...d,
                // A revalidate URL is only built against a configured origin.
                config: {
                    ...d.config,
                    origin: 'https://puter.test',
                    teams_enabled: true,
                },
                services: {
                    oidc: {
                        getLinkedProviderForUser: () =>
                            timed(events, 'oidc', 30, () => 'google'),
                    },
                },
                stores: Object.assign(Object.create(d.stores), {
                    team: {
                        standingOf: () =>
                            timed(events, 'seat', 10, () => ({
                                seat: {
                                    team_uid: 'team-1',
                                    team_name: 'Team One',
                                },
                                requires2fa: false,
                            })),
                    },
                }),
            },
            { isUser: true },
        );

        // The seat was asked for before the slower provider answered.
        expect(events.indexOf('seat:start')).toBeLessThan(
            events.indexOf('oidc:end'),
        );
        expect(tailKeys(details)).toEqual([
            'oidc_revalidate_url',
            'directories',
            'team',
            'last_activity_ts',
        ]);
        expect(details.oidc_revalidate_url).toContain(
            '/auth/oidc/google/start?flow=revalidate',
        );
        expect(details.team).toEqual({
            uid: 'team-1',
            name: 'Team One',
            role: 'member',
        });
    });

    it('keeps each failure to its own part, warning in payload order', async () => {
        const user = {
            ...(await makeUser()),
            password: null,
            last_activity_ts: '2026-01-02 03:04:05',
        };
        const events: string[] = [];
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const d = deps();
        let details: Record<string, unknown>;
        try {
            details = await buildUserDetails(
                user,
                {
                    ...d,
                    config: { ...d.config, teams_enabled: true },
                    services: {
                        oidc: {
                            getLinkedProviderForUser: () =>
                                timed(events, 'oidc', 1, () => {
                                    throw new Error('oidc down');
                                }),
                        },
                    },
                    stores: Object.assign(Object.create(d.stores), {
                        team: {
                            standingOf: () =>
                                timed(events, 'seat', 5, () => {
                                    throw new Error('seat down');
                                }),
                        },
                    }),
                },
                { isUser: true },
            );
            // Another file's server can log to the console of this worker.
            const own = warn.mock.calls.filter(([message]) =>
                String(message).startsWith('[user-details]'),
            );
            expect(own).toEqual([
                ['[user-details] team lookup failed:', expect.any(Error)],
            ]);
        } finally {
            warn.mockRestore();
        }
        expect(tailKeys(details)).toEqual(['directories', 'last_activity_ts']);
    });
});

describe('the revalidate URL', () => {
    it("uses an auth.reauth.options listener's URL for an OIDC-only account", async () => {
        const user = { ...(await makeUser()), password: null };
        const listener = (
            _key: unknown,
            data: { userUuid: string; revalidateUrl: string | null },
        ) => {
            if (data.userUuid === user.uuid) {
                data.revalidateUrl = 'https://puter.test/auth/sso/revalidate';
            }
        };
        server.clients.event.on('auth.reauth.options', listener);
        try {
            const details = await buildUserDetails(user, deps(), {
                isUser: true,
            });
            expect(details.oidc_revalidate_url).toBe(
                'https://puter.test/auth/sso/revalidate',
            );
        } finally {
            server.clients.event.off('auth.reauth.options', listener);
        }
    });

    it('does not ask for one for a password account', async () => {
        const user = await makeUser();
        const heard: string[] = [];
        const listener = (_key: unknown, data: { userUuid: string }) => {
            heard.push(data.userUuid);
        };
        server.clients.event.on('auth.reauth.options', listener);
        try {
            const details = await buildUserDetails(user, deps(), {
                isUser: true,
            });
            expect(details).not.toHaveProperty('oidc_revalidate_url');
            expect(heard).not.toContain(user.uuid);
        } finally {
            server.clients.event.off('auth.reauth.options', listener);
        }
    });
});

describe('the team a seat belongs to', () => {
    it('names it for the account itself', async () => {
        const user = await makeUser();
        installSeatStub(server as never, [user.id], {
            teamUid: 'team-xyz',
            teamName: 'Acme Corp',
            role: 'admin',
        });
        (deps().config as { teams_enabled?: boolean }).teams_enabled = true;

        const details = await buildUserDetails(user, deps(), { isUser: true });
        expect(details.team).toEqual({
            uid: 'team-xyz',
            name: 'Acme Corp',
            role: 'admin',
        });
    });

    it('withholds it from an app actor', async () => {
        // Same class as the phone number: a seat's employer is not an app's
        // business.
        const user = await makeUser();
        installSeatStub(server as never, [user.id], { teamName: 'Acme Corp' });
        (deps().config as { teams_enabled?: boolean }).teams_enabled = true;

        const details = await buildUserDetails(user, deps(), { isUser: false });
        expect(details).not.toHaveProperty('team');
    });

    it('names none where teams is not installed', async () => {
        const user = await makeUser();
        (deps().config as { teams_enabled?: boolean }).teams_enabled = true;

        const details = await buildUserDetails(user, deps(), { isUser: true });
        expect(details).not.toHaveProperty('team');
    });
});

describe('whether an account has to set up 2FA for its team', () => {
    const detailsOf = async (
        fields: Record<string, unknown>,
        isUser = true,
        requires2fa: () => Promise<boolean> = async () => true,
    ) => {
        const d = deps();
        return buildUserDetails(
            { ...(await makeUser()), ...fields },
            {
                ...d,
                config: { ...d.config, teams_enabled: true },
                stores: Object.assign(Object.create(d.stores), {
                    team: {
                        standingOf: async () => ({
                            seat: null,
                            requires2fa: await requires2fa(),
                        }),
                    },
                }),
            },
            { isUser },
        );
    };

    it('says so to the account, until it has 2FA', async () => {
        expect(await detailsOf({})).toMatchObject({ requires2faSetup: true });
        expect(await detailsOf({ otp_enabled: 1 })).not.toHaveProperty(
            'requires2faSetup',
        );
    });

    it('says nothing to an app, or where no team asks for it', async () => {
        expect(await detailsOf({}, false)).not.toHaveProperty(
            'requires2faSetup',
        );
        expect(await detailsOf({}, true, async () => false)).not.toHaveProperty(
            'requires2faSetup',
        );
    });

    it('still answers when the rule can’t be read', async () => {
        const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
        const details = await detailsOf({}, true, async () => {
            throw new Error('down');
        });
        warn.mockRestore();
        expect(details.username).toBeTruthy();
        expect(details).not.toHaveProperty('requires2faSetup');
    });
});

describe('scrubSensitive', () => {
    it('removes credentials and identifiers at any depth', () => {
        const payload = {
            username: 'u',
            phone: '+1',
            metadata: { tmp_password: 'x', nested: [{ otp_secret: 'y' }] },
        };
        scrubSensitive(payload);
        expect(payload).toEqual({
            username: 'u',
            metadata: { nested: [{}] },
        });
    });
});

describe('withoutSecrets', () => {
    it('drops credentials and single-use tokens, and keeps every other column', () => {
        const row = {
            id: 7,
            uuid: 'u-7',
            username: 'u',
            phone: '+1',
            signup_ip: '192.0.2.1',
            password: '$2b$hash',
            otp_secret: 's',
            otp_recovery_codes: 'a,b',
            pass_recovery_token: 't1',
            email_confirm_code: '123456',
            email_confirm_token: 't2',
            change_email_confirm_token: 't3',
            metadata: { tmp_password: 'x', theme: 'dark' },
        } as unknown as UserRow;
        expect(withoutSecrets(row)).toEqual({
            id: 7,
            uuid: 'u-7',
            username: 'u',
            phone: '+1',
            signup_ip: '192.0.2.1',
            metadata: { theme: 'dark' },
            hasPassword: true,
        });
        expect(row.metadata).toEqual({ tmp_password: 'x', theme: 'dark' });
        expect(
            withoutSecrets({ ...row, password: null } as unknown as UserRow)
                .hasPassword,
        ).toBe(false);
    });
});

describe('passwordTag', () => {
    it('changes with the stored hash and reveals none of it', () => {
        const tag = passwordTag({ password: '$2b$08$firsthash' });
        expect(tag).toMatch(/^[0-9a-f]{16}$/);
        expect(passwordTag({ password: '$2b$08$firsthash' })).toBe(tag);
        expect(passwordTag({ password: '$2b$08$otherhash' })).not.toBe(tag);
        expect(tag).not.toContain('firsthash');
        expect(passwordTag({ password: null })).toBeNull();
        expect(passwordTag({})).toBeNull();
    });
});

describe('isTemporaryAccount', () => {
    it('is an account with neither a password nor an email', () => {
        expect(isTemporaryAccount({ password: null, email: null })).toBe(true);
        expect(isTemporaryAccount({})).toBe(true);
        expect(isTemporaryAccount({ password: null, email: 'a@b.c' })).toBe(
            false,
        );
        expect(isTemporaryAccount({ password: 'hash', email: null })).toBe(
            false,
        );
    });

    it('reads hasPassword before password', () => {
        expect(isTemporaryAccount({ hasPassword: true, email: null })).toBe(
            false,
        );
        expect(
            isTemporaryAccount({ hasPassword: false, password: 'hash' }),
        ).toBe(true);
    });

    it('counts an empty string as missing only with blankIsMissing', () => {
        expect(isTemporaryAccount({ password: null, email: '' })).toBe(false);
        expect(
            isTemporaryAccount(
                { password: null, email: '' },
                { blankIsMissing: true },
            ),
        ).toBe(true);
        expect(
            isTemporaryAccount(
                { password: '', email: null },
                { blankIsMissing: true },
            ),
        ).toBe(true);
    });
});
