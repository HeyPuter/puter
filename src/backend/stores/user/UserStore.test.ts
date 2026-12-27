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

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { setupTestServer } from '../../testUtil.ts';
import { PuterServer } from '../../server.ts';
import { cleanEmail } from '../../util/email.ts';
import { EMAIL_HOLDERS_LIMIT, isOwnedEmailConflict } from './UserStore.ts';

describe('UserStore', () => {
    let server: PuterServer;

    beforeAll(async () => {
        server = await setupTestServer();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    it('keeps cached booleans normalized after update', async () => {
        const username = `us-${Math.random().toString(36).slice(2, 10)}`;
        const user = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
        });

        await server.stores.user.update(user.id, {
            email_confirmed: false,
            requires_email_confirmation: true,
        });

        const cachedUser = await server.stores.user.getById(user.id);

        expect(cachedUser?.email_confirmed).toBe(false);
        expect(cachedUser?.requires_email_confirmation).toBe(true);
        expect(typeof cachedUser?.email_confirmed).toBe('boolean');
        expect(typeof cachedUser?.requires_email_confirmation).toBe('boolean');
    });

    it('moves last_activity_ts forward, never back', async () => {
        const username = `us-${Math.random().toString(36).slice(2, 10)}`;
        const user = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: null,
        });
        const stored = async () =>
            (
                await server.clients.db.read(
                    'SELECT `last_activity_ts` FROM `user` WHERE `id` = ?',
                    [user.id],
                )
            )[0]?.last_activity_ts;

        await server.stores.user.touchLastActivity(
            user.id,
            '2026-05-02 10:00:00',
        );
        await server.stores.user.touchLastActivity(
            user.id,
            '2026-05-01 10:00:00',
        );
        expect(String(await stored())).toContain('2026-05-02');
    });

    it('keeps both keys of two concurrent metadata updates', async () => {
        const username = `us-${Math.random().toString(36).slice(2, 10)}`;
        const user = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: null,
        });
        await server.stores.user.updateMetadata(user.id, { kept: 1 });

        await Promise.all([
            server.stores.user.updateMetadata(user.id, { first: true }),
            server.stores.user.updateMetadata(user.id, { second: true }),
        ]);

        const [row] = await server.clients.db.read(
            'SELECT `metadata` FROM `user` WHERE `id` = ?',
            [user.id],
        );
        const stored =
            typeof row?.metadata === 'string'
                ? JSON.parse(row.metadata)
                : row?.metadata;
        expect(stored).toEqual({ kept: 1, first: true, second: true });
        expect((await server.stores.user.getById(user.id))?.metadata).toEqual(
            { kept: 1, first: true, second: true },
        );
    });

    it('sets one metadata key in place, keeping the others', async () => {
        const username = `us-${Math.random().toString(36).slice(2, 10)}`;
        const user = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: null,
        });
        await server.stores.user.setMetadataKey(user.id, 'first', true);
        await server.stores.user.setMetadataKey(user.id, 'second', 'x');
        await server.stores.user.setMetadataKey(user.id, 'first', null);

        const [row] = await server.clients.db.read(
            'SELECT `metadata` FROM `user` WHERE `id` = ?',
            [user.id],
        );
        const stored =
            typeof row?.metadata === 'string'
                ? JSON.parse(row.metadata)
                : row?.metadata;
        expect(stored).toEqual({ first: null, second: 'x' });
        await expect(
            server.stores.user.setMetadataKey(user.id, 'a"b', true),
        ).rejects.toThrow('invalid metadata key');
    });

    it('leaves the cached user fresh after setMetadataKey, even when a replica lags', async () => {
        const username = `us-${Math.random().toString(36).slice(2, 10)}`;
        const user = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: null,
        });
        await server.stores.user.getById(user.id);
        const [stale] = await server.clients.db.pread(
            'SELECT * FROM `user` WHERE `id` = ? LIMIT 1',
            [user.id],
        );
        const lagging = vi
            .spyOn(server.clients.db, 'tryHardRead')
            .mockImplementation(async (sql: string, params?: unknown[]) =>
                sql.startsWith('SELECT * FROM `user`') &&
                params?.[0] === user.id
                    ? [stale]
                    : [],
            );
        try {
            await server.stores.user.setMetadataKey(user.id, 'flag', false);
            const cached = await server.stores.user.getById(user.id);
            expect(cached?.metadata?.flag).toBe(false);
            expect(lagging).not.toHaveBeenCalled();
        } finally {
            lagging.mockRestore();
        }
    });

    it('tells whether a uuid has an account, from the primary', async () => {
        const username = `us-${Math.random().toString(36).slice(2, 10)}`;
        const user = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: null,
        });
        const pread = vi.spyOn(server.clients.db, 'pread');
        try {
            expect(
                await server.stores.user.existsByUuidOnPrimary(user.uuid),
            ).toBe(true);
            expect(
                await server.stores.user.existsByUuidOnPrimary(uuidv4()),
            ).toBe(false);
            expect(await server.stores.user.existsByUuidOnPrimary('')).toBe(
                false,
            );
            expect(pread).toHaveBeenCalledTimes(2);
        } finally {
            pread.mockRestore();
        }
    });

    it('stops resolving an email the account no longer holds', async () => {
        const username = `us-${Math.random().toString(36).slice(2, 10)}`;
        const oldEmail = `${username}-old@test.local`;
        const newEmail = `${username}-new@test.local`;
        const user = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: oldEmail,
        });

        // Warm the by-email key, then move the account to a new address.
        expect((await server.stores.user.getByEmail(oldEmail))?.id).toBe(
            user.id,
        );
        await server.stores.user.update(user.id, {
            email: newEmail,
            clean_email: newEmail,
        });

        // The old address is no longer this account's — a cached copy of the
        // pre-update row answering for it is what let a replaced email keep
        // working as a login.
        expect(await server.stores.user.getByEmail(oldEmail)).toBeNull();
        expect((await server.stores.user.getByEmail(newEmail))?.id).toBe(
            user.id,
        );
    });

    it('stops resolving a username the account no longer holds', async () => {
        const oldUsername = `us-${Math.random().toString(36).slice(2, 10)}`;
        const newUsername = `${oldUsername}-renamed`;
        const user = await server.stores.user.create({
            username: oldUsername,
            uuid: uuidv4(),
            password: null,
            email: `${oldUsername}@test.local`,
        });

        expect((await server.stores.user.getByUsername(oldUsername))?.id).toBe(
            user.id,
        );
        await server.stores.user.update(user.id, { username: newUsername });

        expect(await server.stores.user.getByUsername(oldUsername)).toBeNull();
        expect((await server.stores.user.getByUsername(newUsername))?.id).toBe(
            user.id,
        );
    });

    it('stops resolving an email revoked from a competing account', async () => {
        const shared = `shared-${Math.random().toString(36).slice(2, 10)}@test.local`;
        const makeClaimant = async () => {
            const username = `uc-${Math.random().toString(36).slice(2, 10)}`;
            return server.stores.user.create({
                username,
                uuid: uuidv4(),
                password: null,
                email: shared,
                clean_email: shared,
            });
        };

        // Both start as unconfirmed placeholders — the only shape in which two
        // rows may hold one address. The winner then confirms it.
        const loser = await makeClaimant();
        const winner = await makeClaimant();

        // Warm the loser's cache entries before its claim is revoked.
        expect((await server.stores.user.getById(loser.id))?.email).toBe(
            shared,
        );

        const holders = await server.stores.user.listEmailHolders(
            shared,
            winner.id,
        );
        expect(holders.map((row) => row.id)).toEqual([loser.id]);
        expect(
            await server.stores.user.confirmEmailIfCurrent(
                winner.id,
                shared,
                { releaseIds: [loser.id] },
            ),
        ).toBe(true);

        const strippedLoser = await server.stores.user.getById(loser.id);
        expect(strippedLoser?.email).toBeNull();
        expect(strippedLoser?.email_confirmed).toBe(false);
        expect((await server.stores.user.getByEmail(shared))?.id).toBe(
            winner.id,
        );
    });

    it('refuses a second account owning the same address', async () => {
        const shared = `owned-${Math.random().toString(36).slice(2, 10)}@test.local`;
        const makeOwner = (password: string | null) =>
            server.stores.user.create({
                username: `uo-${Math.random().toString(36).slice(2, 10)}`,
                uuid: uuidv4(),
                password,
                email: shared,
                clean_email: shared,
            });

        await makeOwner('hashed');

        // A placeholder may still share the address...
        await expect(makeOwner(null)).resolves.toBeTruthy();

        // ...but a second row that could drive password recovery for that
        // inbox may not, however the application-level guards behaved.
        await expect(makeOwner('hashed')).rejects.toThrow(
            /idx_user_owned_email/,
        );
    });

    it('resolves a shared address to the row that owns it', async () => {
        const shared = `pref-${Math.random().toString(36).slice(2, 10)}@test.local`;
        const placeholder = await server.stores.user.create({
            username: `up-${Math.random().toString(36).slice(2, 10)}`,
            uuid: uuidv4(),
            password: null,
            email: shared,
            clean_email: shared,
        });
        const owner = await server.stores.user.create({
            username: `uw-${Math.random().toString(36).slice(2, 10)}`,
            uuid: uuidv4(),
            password: 'hashed',
            email: shared,
            clean_email: shared,
        });

        // The placeholder has the lower id, so an unordered LIMIT 1 would be
        // free to return it — and login and password recovery both resolve
        // through here.
        expect(placeholder.id).toBeLessThan(owner.id);
        expect(
            (await server.stores.user.getByEmail(shared, { cached: false }))
                ?.id,
        ).toBe(owner.id);
        expect((await server.stores.user.findEmailOwner(shared))?.id).toBe(
            owner.id,
        );
    });

    it('keeps a placeholder from shadowing the owner in the cache', async () => {
        const shared = `cached-${Math.random().toString(36).slice(2, 10)}@test.local`;
        const owner = await server.stores.user.create({
            username: `uk-${Math.random().toString(36).slice(2, 10)}`,
            uuid: uuidv4(),
            password: 'hashed',
            email: shared,
            clean_email: shared,
        });
        // Warm the address-keyed entry, so the placeholder below has something
        // to overwrite.
        expect((await server.stores.user.getByEmail(shared))?.id).toBe(
            owner.id,
        );

        await server.stores.user.create({
            username: `ul-${Math.random().toString(36).slice(2, 10)}`,
            uuid: uuidv4(),
            password: null,
            email: shared,
            clean_email: shared,
        });

        // Cached lookups are how login and password recovery resolve an
        // address, and ordering the SQL does nothing for them — the placeholder
        // must never be written under the address in the first place.
        expect((await server.stores.user.getByEmail(shared))?.id).toBe(
            owner.id,
        );
    });

    it('lets only one of two concurrent signups claim a placeholder row', async () => {
        const email = `claim-${Math.random().toString(36).slice(2, 10)}@test.local`;
        const placeholder = await server.stores.user.create({
            username: `uq-${Math.random().toString(36).slice(2, 10)}`,
            uuid: uuidv4(),
            password: null,
            email,
            clean_email: email,
        });

        // The address never changes hands here — the row already holds it — so
        // the unique index has nothing to catch. Only the guard stops the
        // second write from overwriting the first.
        const claim = (username: string) =>
            server.stores.user.claimPlaceholder(placeholder.id, email, {
                username,
                password: `hash-${username}`,
                uuid: uuidv4(),
                email_confirmed: 0,
            });

        const first = await claim('winner');
        const second = await claim('loser');

        expect(first).toBe(true);
        expect(second).toBe(false);
        const fresh = await server.stores.user.getById(placeholder.id, {
            force: true,
        });
        expect(fresh?.username).toBe('winner');
        expect(fresh?.password).toBe('hash-winner');
    });

    it('claims no placeholder that lost its address, with or without rows to release', async () => {
        const rand = () => Math.random().toString(36).slice(2, 10);
        for (const releasing of [false, true]) {
            const email = `lost-${rand()}@test.local`;
            const placeholder = await server.stores.user.create({
                username: `ul-${rand()}`,
                uuid: uuidv4(),
                password: null,
                email,
                clean_email: email,
            });
            const rival = releasing
                ? await server.stores.user.create({
                      username: `ur-${rand()}`,
                      uuid: uuidv4(),
                      password: null,
                      email,
                      clean_email: email,
                  })
                : null;
            // Another acquisition took the address off the placeholder.
            await server.stores.user.update(placeholder.id, {
                email: null,
                clean_email: null,
            });
            expect(
                await server.stores.user.claimPlaceholder(
                    placeholder.id,
                    email,
                    {
                        username: `un-${rand()}`,
                        password: 'hashed',
                        uuid: uuidv4(),
                    },
                    rival ? [rival.id] : [],
                ),
            ).toBe(false);
            const fresh = await server.stores.user.getById(placeholder.id, {
                force: true,
            });
            expect(fresh?.password).toBeNull();
            if (rival) {
                expect(
                    (await server.stores.user.getById(rival.id, { force: true }))
                        ?.email,
                ).toBe(email);
            }
        }
    });

    it('retires the placeholder username once the claim converts the row', async () => {
        const email = `retire-${Math.random().toString(36).slice(2, 10)}@test.local`;
        const oldName = `uo-${Math.random().toString(36).slice(2, 10)}`;
        const newName = `un-${Math.random().toString(36).slice(2, 10)}`;
        const placeholder = await server.stores.user.create({
            username: oldName,
            uuid: uuidv4(),
            password: null,
            email,
            clean_email: email,
        });
        // Warm the username-keyed cache entry so a stale hit would surface.
        expect((await server.stores.user.getByUsername(oldName))?.id).toBe(
            placeholder.id,
        );

        expect(
            await server.stores.user.claimPlaceholder(placeholder.id, email, {
                username: newName,
                password: 'hashed',
                uuid: uuidv4(),
            }),
        ).toBe(true);

        expect(await server.stores.user.getByUsername(oldName)).toBeNull();
        expect((await server.stores.user.getByUsername(newName))?.id).toBe(
            placeholder.id,
        );
    });

    it('tells an address conflict apart from other unique violations', async () => {
        const username = `udup-${Math.random().toString(36).slice(2, 10)}`;
        await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: 'hashed',
            email: `${username}@test.local`,
            clean_email: `${username}@test.local`,
        });

        // A duplicate username raises the same unique-violation code. Reading
        // it as an address conflict would report the wrong error to the user.
        let usernameError: unknown;
        try {
            await server.stores.user.create({
                username,
                uuid: uuidv4(),
                password: 'hashed',
                email: `other-${username}@test.local`,
                clean_email: `other-${username}@test.local`,
            });
        } catch (e) {
            usernameError = e;
        }
        expect(usernameError).toBeTruthy();
        expect(isOwnedEmailConflict(usernameError)).toBe(false);

        let emailError: unknown;
        try {
            await server.stores.user.create({
                username: `${username}-2`,
                uuid: uuidv4(),
                password: 'hashed',
                email: `${username}@test.local`,
                clean_email: `${username}@test.local`,
            });
        } catch (e) {
            emailError = e;
        }
        expect(isOwnedEmailConflict(emailError)).toBe(true);
    });

    it('finds an address holder through its canonical form', async () => {
        const suffix = Math.random().toString(36).slice(2, 10);
        const stored = `first.last.${suffix}+tag@gmail.com`;
        const owner = await server.stores.user.create({
            username: `uc-${suffix}`,
            uuid: uuidv4(),
            password: 'hashed',
            email: stored,
            clean_email: cleanEmail(stored),
        });

        // A gmail alias of a stored address has to resolve to the same account,
        // or signup would happily mint a second one for the same inbox.
        expect(
            (
                await server.stores.user.findEmailOwner(
                    `firstlast${suffix}@gmail.com`,
                )
            )?.id,
        ).toBe(owner.id);
    });

    it('counts other accounts holding the same phone number', async () => {
        const phone = `+1415555${Math.floor(1000 + Math.random() * 9000)}`;
        const makeUser = async () => {
            const username = `up-${Math.random().toString(36).slice(2, 10)}`;
            const user = await server.stores.user.create({
                username,
                uuid: uuidv4(),
                password: null,
                email: `${username}@test.local`,
            });
            await server.stores.user.update(user.id, { phone });
            return user;
        };

        const first = await makeUser();
        expect(
            await server.stores.user.countOthersByPhone(phone, first.id),
        ).toBe(0);

        const second = await makeUser();
        expect(
            await server.stores.user.countOthersByPhone(phone, first.id),
        ).toBe(1);
        expect(
            await server.stores.user.countOthersByPhone(phone, second.id),
        ).toBe(1);
        // A caller that isn't among the holders sees both.
        expect(await server.stores.user.countOthersByPhone(phone, -1)).toBe(2);
        // Unknown number counts zero.
        expect(
            await server.stores.user.countOthersByPhone('+19995550000', -1),
        ).toBe(0);
    });

    describe('handing an address over', () => {
        const rand = () => Math.random().toString(36).slice(2, 10);
        /** An account that signed up with `email` and never confirmed it. */
        const unconfirmedHolder = (email: string) =>
            server.stores.user.create({
                username: `uh-${rand()}`,
                uuid: uuidv4(),
                password: 'hashed',
                email,
                clean_email: cleanEmail(email),
            });
        const emailOf = async (id: number) =>
            (await server.stores.user.getById(id, { force: true }))?.email;

        it('takeEmail clears the rival and writes the taker together', async () => {
            const email = `take-${rand()}@test.local`;
            const rival = await unconfirmedHolder(email);
            const taker = await server.stores.user.create({
                username: `ut-${rand()}`,
                uuid: uuidv4(),
                password: 'hashed',
                email: null,
            });
            expect(
                await server.stores.user.takeEmail(email, [rival.id], taker.id, {
                    email,
                    clean_email: cleanEmail(email),
                    email_confirmed: 1,
                }),
            ).toBe(true);
            expect(await emailOf(rival.id)).toBeNull();
            expect(await emailOf(taker.id)).toBe(email);
        });

        it('takeEmail leaves the rival its address when the taker write is refused', async () => {
            const email = `take-${rand()}@test.local`;
            const rival = await unconfirmedHolder(email);
            const other = await server.stores.user.create({
                username: `uo-${rand()}`,
                uuid: uuidv4(),
                password: null,
                email: null,
            });
            const taker = await server.stores.user.create({
                username: `ut-${rand()}`,
                uuid: uuidv4(),
                password: 'hashed',
                email: null,
            });
            // A username another account holds: the database refuses the write.
            await expect(
                server.stores.user.takeEmail(email, [rival.id], taker.id, {
                    email,
                    clean_email: cleanEmail(email),
                    email_confirmed: 1,
                    username: other.username,
                }),
            ).rejects.toThrow();
            expect(await emailOf(rival.id)).toBe(email);
            expect(await emailOf(taker.id)).toBeNull();
        });

        it('takeEmail with onlyIfNoEmail writes nothing to a taker that has an address', async () => {
            const email = `take-${rand()}@test.local`;
            const rival = await unconfirmedHolder(email);
            const taker = await server.stores.user.create({
                username: `ut-${rand()}`,
                uuid: uuidv4(),
                password: 'hashed',
                email: `own-${rand()}@test.local`,
            });
            expect(
                await server.stores.user.takeEmail(
                    email,
                    [rival.id],
                    taker.id,
                    { email, clean_email: cleanEmail(email) },
                    { onlyIfNoEmail: true },
                ),
            ).toBe(false);
            expect(await emailOf(rival.id)).toBe(email);
            expect(await emailOf(taker.id)).toBe(taker.email);
        });

        it('takeEmail with onlyIfTemporary writes nothing to a taker that has a password', async () => {
            const email = `take-${rand()}@test.local`;
            const make = (password: string | null) =>
                server.stores.user.create({
                    username: `ut-${rand()}`,
                    uuid: uuidv4(),
                    password,
                    email: null,
                });
            const take = (id: number) =>
                server.stores.user.takeEmail(
                    email,
                    [],
                    id,
                    { email, clean_email: cleanEmail(email) },
                    { onlyIfTemporary: true },
                );
            const [permanent, temporary] = [
                await make('hashed'),
                await make(null),
            ];
            expect(await take(permanent.id)).toBe(false);
            expect(await emailOf(permanent.id)).toBeNull();
            expect(await take(temporary.id)).toBe(true);
            expect(await take(temporary.id)).toBe(false);
            expect(await emailOf(temporary.id)).toBe(email);
        });

        it('confirmEmailIfCurrent leaves the rival its address when the taker moved on', async () => {
            const email = `take-${rand()}@test.local`;
            const rival = await unconfirmedHolder(email);
            const taker = await server.stores.user.create({
                username: `ut-${rand()}`,
                uuid: uuidv4(),
                password: 'hashed',
                email: `elsewhere-${rand()}@test.local`,
            });
            expect(
                await server.stores.user.confirmEmailIfCurrent(
                    taker.id,
                    email,
                    { releaseIds: [rival.id] },
                ),
            ).toBe(false);
            expect(await emailOf(rival.id)).toBe(email);
        });

        it('takeEmail locks the taker and the rival before clearing anyone', async () => {
            const email = `take-${rand()}@test.local`;
            const rival = await unconfirmedHolder(email);
            // Password-less, so both can hold the unconfirmed address.
            const taker = await server.stores.user.create({
                username: `ut-${rand()}`,
                uuid: uuidv4(),
                password: null,
                email,
                clean_email: cleanEmail(email),
            });
            const db = server.clients.db;
            const original = db.batchWrite.bind(db);
            // Runs the batch's locks, then moves the taker off the address,
            // then the rest: the clears must see the move.
            const spy = vi
                .spyOn(db, 'batchWrite')
                .mockImplementationOnce(async (entries, opts) => {
                    const first = await original(entries.slice(0, 2), opts);
                    await db.write(
                        'UPDATE `user` SET `email` = ?, `clean_email` = ? WHERE `id` = ?',
                        [`moved-${email}`, `moved-${email}`, taker.id],
                    );
                    return [
                        ...first,
                        ...(await original(entries.slice(2), opts)),
                    ];
                });
            try {
                expect(
                    await server.stores.user.confirmEmailIfCurrent(
                        taker.id,
                        email,
                        { releaseIds: [rival.id] },
                    ),
                ).toBe(false);
                const [entries] = spy.mock.calls[0]!;
                expect(entries.slice(0, 2)).toEqual(
                    [rival.id, taker.id].map((id) => ({
                        statement: 'UPDATE `user` SET `id` = `id` WHERE `id` = ?',
                        values: [id],
                    })),
                );
            } finally {
                spy.mockRestore();
            }
            expect(await emailOf(rival.id)).toBe(email);
        });

        it('takeEmail locks every row it writes in ascending id order', async () => {
            const db = server.clients.db;
            const spy = vi.spyOn(db, 'batchWrite');
            try {
                // Once with the taker newer than its rivals, once older.
                for (const takerFirst of [false, true]) {
                    const email = `take-${rand()}@test.local`;
                    const newTaker = () =>
                        server.stores.user.create({
                            username: `ut-${rand()}`,
                            uuid: uuidv4(),
                            password: 'hashed',
                            email: null,
                        });
                    const early = takerFirst ? await newTaker() : null;
                    // Password-less, so two can hold the unconfirmed address.
                    const placeholder = () =>
                        server.stores.user.create({
                            username: `up-${rand()}`,
                            uuid: uuidv4(),
                            password: null,
                            email,
                            clean_email: cleanEmail(email),
                        });
                    const rivals = [await placeholder(), await placeholder()];
                    const taker = early ?? (await newTaker());
                    spy.mockClear();
                    expect(
                        await server.stores.user.takeEmail(
                            email,
                            [rivals[1]!.id, rivals[0]!.id],
                            taker.id,
                            { email, clean_email: cleanEmail(email) },
                        ),
                    ).toBe(true);
                    const [entries] = spy.mock.calls[0]!;
                    const ids = [taker.id, ...rivals.map(({ id }) => id)].sort(
                        (a, b) => a - b,
                    );
                    expect(entries.slice(0, 3)).toEqual(
                        ids.map((id) => ({
                            statement:
                                'UPDATE `user` SET `id` = `id` WHERE `id` = ?',
                            values: [id],
                        })),
                    );
                    // The clears follow in the same order, the taker's write last.
                    expect(
                        entries.slice(3, 5).map(({ values }) => values.at(-3)),
                    ).toEqual(rivals.map(({ id }) => id));
                }
            } finally {
                spy.mockRestore();
            }
        });

        const deadlock = () =>
            Object.assign(new Error('Deadlock found when trying to get lock'), {
                code: 'ER_LOCK_DEADLOCK',
                errno: 1213,
            });

        it('takeEmail has the client retry its batch on lock conflicts', async () => {
            const email = `take-${rand()}@test.local`;
            const rival = await unconfirmedHolder(email);
            const taker = await server.stores.user.create({
                username: `ut-${rand()}`,
                uuid: uuidv4(),
                password: 'hashed',
                email: null,
            });
            const db = server.clients.db;
            const spy = vi.spyOn(db, 'batchWrite');
            try {
                expect(
                    await server.stores.user.takeEmail(
                        email,
                        [rival.id],
                        taker.id,
                        { email, clean_email: cleanEmail(email) },
                    ),
                ).toBe(true);
                expect(spy).toHaveBeenCalledTimes(1);
                expect(spy.mock.calls[0]![1]).toEqual({
                    retryLockConflicts: true,
                });
            } finally {
                spy.mockRestore();
            }
            expect(await emailOf(rival.id)).toBeNull();
            expect(await emailOf(taker.id)).toBe(email);
        });

        it('takeEmail answers 409 for a lock conflict the retries did not clear', async () => {
            const email = `take-${rand()}@test.local`;
            const rival = await unconfirmedHolder(email);
            const taker = await server.stores.user.create({
                username: `ut-${rand()}`,
                uuid: uuidv4(),
                password: 'hashed',
                email: null,
            });
            const db = server.clients.db;
            const spy = vi
                .spyOn(db, 'batchWrite')
                .mockImplementation(async () => {
                    throw deadlock();
                });
            try {
                await expect(
                    server.stores.user.takeEmail(email, [rival.id], taker.id, {
                        email,
                        clean_email: cleanEmail(email),
                    }),
                ).rejects.toMatchObject({
                    statusCode: 409,
                    legacyCode: 'conflict',
                });
                expect(spy).toHaveBeenCalledTimes(1);
            } finally {
                spy.mockRestore();
            }
            expect(await emailOf(rival.id)).toBe(email);
            expect(await emailOf(taker.id)).toBeNull();
        });

        it('create leaves the rival its address when the insert is refused', async () => {
            const email = `take-${rand()}@test.local`;
            const rival = await unconfirmedHolder(email);
            const taken = await server.stores.user.create({
                username: `uo-${rand()}`,
                uuid: uuidv4(),
                password: null,
                email: null,
            });
            await expect(
                server.stores.user.create(
                    {
                        username: taken.username,
                        uuid: uuidv4(),
                        password: 'hashed',
                        email,
                        clean_email: cleanEmail(email),
                        email_confirmed: 1,
                    },
                    { release: { email, ids: [rival.id] } },
                ),
            ).rejects.toThrow();
            expect(await emailOf(rival.id)).toBe(email);
        });

        it('create with a release takes the address off the rival', async () => {
            const email = `take-${rand()}@test.local`;
            const rival = await unconfirmedHolder(email);
            const created = await server.stores.user.create(
                {
                    username: `un-${rand()}`,
                    uuid: uuidv4(),
                    password: 'hashed',
                    email,
                    clean_email: cleanEmail(email),
                    email_confirmed: 1,
                },
                { release: { email, ids: [rival.id] } },
            );
            expect(await emailOf(rival.id)).toBeNull();
            expect(await emailOf(created.id)).toBe(email);
        });

        it('listEmailHolders refuses rather than answer from a truncated list', async () => {
            const email = `crowd-${rand()}@test.local`;
            for (let i = 0; i < EMAIL_HOLDERS_LIMIT; i++) {
                await server.stores.user.create({
                    username: `uc-${rand()}`,
                    uuid: uuidv4(),
                    password: null,
                    email,
                    clean_email: email,
                });
            }
            await expect(
                server.stores.user.listEmailHolders(email, -1),
            ).rejects.toMatchObject({ statusCode: 400 });
        });
    });
});

describe('UserStore batched and uncached lookups', () => {
    let server: PuterServer;

    beforeAll(async () => {
        server = await setupTestServer();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const makeUser = async (overrides: Record<string, unknown> = {}) => {
        const username = `ub-${Math.random().toString(36).slice(2, 10)}`;
        return server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            ...overrides,
        } as never);
    };

    it('getByIds resolves known ids, skips unknown ones and dedupes input', async () => {
        const a = await makeUser();
        const b = await makeUser();

        const found = await server.stores.user.getByIds([
            a.id,
            b.id,
            a.id,
            99999999,
            null as never,
            undefined as never,
        ]);

        expect(found.size).toBe(2);
        expect(found.get(a.id)?.username).toBe(a.username);
        expect(found.get(b.id)?.username).toBe(b.username);
    });

    it('getByIds tolerates empty and non-array input', async () => {
        expect((await server.stores.user.getByIds([])).size).toBe(0);
        expect((await server.stores.user.getByIds(null as never)).size).toBe(0);
    });

    it('getByUuids resolves known uuids, skips unknown ones and dedupes input', async () => {
        const a = await makeUser();
        const b = await makeUser();
        // Warm one so the lookup mixes cache hits and database reads.
        await server.stores.user.getByUuid(a.uuid);

        const found = await server.stores.user.getByUuids([
            a.uuid,
            b.uuid,
            a.uuid,
            uuidv4(),
            42 as never,
        ]);

        expect(found.size).toBe(2);
        expect(found.get(a.uuid)?.id).toBe(a.id);
        expect(found.get(b.uuid)?.id).toBe(b.id);
    });

    it('getByUuids tolerates empty and non-array input', async () => {
        expect((await server.stores.user.getByUuids([])).size).toBe(0);
        expect((await server.stores.user.getByUuids(null as never)).size).toBe(
            0,
        );
    });

    it('getByIds serves warm ids from cache and cold ids from the database', async () => {
        const warm = await makeUser();
        const cold = await makeUser();
        // Warm only the first id's cache entry.
        await server.stores.user.getById(warm.id);
        await server.stores.user.invalidateById(cold.id);

        await server.clients.db.write(
            'UPDATE `user` SET `username` = ? WHERE `id` = ?',
            [`${cold.username}-renamed`, cold.id],
        );

        const found = await server.stores.user.getByIds([warm.id, cold.id]);
        expect(found.get(warm.id)?.username).toBe(warm.username);
        expect(found.get(cold.id)?.username).toBe(`${cold.username}-renamed`);
    });

    it('getByIds falls back to the database when a cached entry is corrupt', async () => {
        const user = await makeUser();
        await server.stores.user.getById(user.id);
        await server.clients.redis.set(`users:id:${user.id}`, 'not-json');

        const found = await server.stores.user.getByIds([user.id]);
        expect(found.get(user.id)?.username).toBe(user.username);
    });

    it('getByCleanEmail finds the account behind an aliased address', async () => {
        const user = await makeUser();
        await server.stores.user.update(user.id, {
            clean_email: `canonical-${user.username}@test.local`,
        });

        const found = await server.stores.user.getByCleanEmail(
            `canonical-${user.username}@test.local`,
        );
        expect(found?.id).toBe(user.id);
    });

    it('getByCleanEmail returns null for empty, unknown, or non-latin1 values', async () => {
        expect(await server.stores.user.getByCleanEmail('')).toBeNull();
        expect(
            await server.stores.user.getByCleanEmail('nobody@test.local'),
        ).toBeNull();
        // Outside latin1 — no stored row could match, so it never reaches SQL.
        expect(
            await server.stores.user.getByCleanEmail('日本語@test.local'),
        ).toBeNull();
    });

    describe('billing customer id', () => {
        beforeAll(async () => {
            // The SQLite schema leaves the column to the billing extension.
            try {
                await server.clients.db.write(
                    'ALTER TABLE user ADD COLUMN stripe_customer_id TEXT',
                    [],
                );
            } catch {
                /* already there */
            }
        });

        it('sets the id only while the account has none, and finds the account by it', async () => {
            const user = await makeUser();
            const customer = `cus_${user.username}`;

            expect(
                await server.stores.user.setStripeCustomerIdIfUnset(
                    user.uuid,
                    customer,
                ),
            ).toBe(true);
            expect(
                await server.stores.user.setStripeCustomerIdIfUnset(
                    user.uuid,
                    `${customer}_later`,
                ),
            ).toBe(false);

            expect(
                (await server.stores.user.getByStripeCustomerId(customer))?.id,
            ).toBe(user.id);
            expect(
                (
                    await server.stores.user.getByStripeCustomerId(customer, {
                        force: true,
                    })
                )?.uuid,
            ).toBe(user.uuid);
            expect(
                await server.stores.user.getByStripeCustomerId(
                    `${customer}_later`,
                ),
            ).toBeNull();
            expect(await server.stores.user.getByStripeCustomerId('')).toBeNull();
        });

        it('refreshes the cached row it wrote', async () => {
            const user = await makeUser();
            await server.stores.user.getByUuid(user.uuid);

            await server.stores.user.setStripeCustomerIdIfUnset(
                user.uuid,
                `cus_${user.username}`,
            );
            expect(
                (await server.stores.user.getByUuid(user.uuid))
                    ?.stripe_customer_id,
            ).toBe(`cus_${user.username}`);
        });

        it('treats an empty stored id as unset, and an unknown account as no write', async () => {
            const user = await makeUser();
            await server.clients.db.write(
                "UPDATE `user` SET `stripe_customer_id` = '' WHERE `id` = ?",
                [user.id],
            );
            expect(
                await server.stores.user.setStripeCustomerIdIfUnset(
                    user.uuid,
                    'cus_after_empty',
                ),
            ).toBe(true);
            expect(
                await server.stores.user.setStripeCustomerIdIfUnset(
                    uuidv4(),
                    'cus_nobody',
                ),
            ).toBe(false);
        });

        it('finds another holder of an id the caller holds too', async () => {
            const [mine, theirs] = [await makeUser(), await makeUser()];
            const customer = `cus_shared_${mine.username}`;
            for (const user of [mine, theirs]) {
                await server.stores.user.update(user.id, {
                    stripe_customer_id: customer,
                });
            }
            for (const [self, other] of [
                [mine, theirs],
                [theirs, mine],
            ]) {
                expect(
                    (
                        await server.stores.user.getByStripeCustomerId(
                            customer,
                            { force: true, excludeUserId: self.id },
                        )
                    )?.id,
                ).toBe(other.id);
            }
        });

        it('reverts the id only while the row still holds the one written', async () => {
            const user = await makeUser();
            await server.stores.user.update(user.id, {
                stripe_customer_id: 'cus_new',
            });
            await server.stores.user.getByUuid(user.uuid);

            expect(
                await server.stores.user.revertStripeCustomerId(
                    user.id,
                    'cus_other',
                    'cus_old',
                ),
            ).toBe(false);
            expect(
                await server.stores.user.revertStripeCustomerId(
                    user.id,
                    'cus_new',
                    null,
                ),
            ).toBe(true);
            expect(
                (await server.stores.user.getByUuid(user.uuid))
                    ?.stripe_customer_id,
            ).toBeNull();
        });
    });

    it('announces every write that names a username, once each', async () => {
        const user = await makeUser();
        const renamed = `${user.username}-2`;
        const emit = vi.spyOn(server.clients.event, 'emit');
        try {
            await server.stores.user.update(user.id, {
                username: user.username,
            });
            await server.stores.user.update(user.id, { username: renamed });
            await server.stores.user.update(user.id, { free_storage: 1 });
            expect(
                emit.mock.calls.filter(([e]) => e === 'user.username-changed'),
            ).toEqual([
                [
                    'user.username-changed',
                    {
                        user_id: user.id,
                        old_username: user.username,
                        new_username: user.username,
                    },
                    {},
                ],
                [
                    'user.username-changed',
                    {
                        user_id: user.id,
                        old_username: user.username,
                        new_username: renamed,
                    },
                    {},
                ],
            ]);
        } finally {
            emit.mockRestore();
        }
    });

    describe('guarded moderation flags', () => {
        it('claims a suspension once, over a replaceable one only, and announces it', async () => {
            const user = await makeUser();
            await server.stores.user.getById(user.id);
            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                expect(
                    await server.stores.user.claimSuspension(user.id, {
                        reason: 'phishing',
                    }),
                ).toBe(true);
                expect(
                    await server.stores.user.claimSuspension(user.id, {
                        reason: 'other',
                        replaceable: ['team_owner_suspended'],
                    }),
                ).toBe(false);
                expect(
                    emit.mock.calls.filter(([e]) => e === 'user.suspended'),
                ).toEqual([['user.suspended', { userId: user.id }, {}]]);
            } finally {
                emit.mockRestore();
            }
            const row = await server.stores.user.getById(user.id);
            expect(row).toMatchObject({ suspended_reason: 'phishing' });
            expect(row?.suspended).toBeTruthy();
            expect(Number(row?.suspended_at)).toBeGreaterThan(0);

            const seat = await makeUser();
            await server.stores.user.update(seat.id, {
                suspended: true,
                suspended_reason: 'team_owner_suspended',
            });
            expect(
                await server.stores.user.claimSuspension(seat.id, {
                    reason: 'other',
                    replaceable: ['team_owner_suspended'],
                }),
            ).toBe(true);
            expect(
                (await server.stores.user.getById(seat.id))?.suspended_reason,
            ).toBe('other');
        });

        describe('with a record that must land with the write', () => {
            const rows = async (userId: number) =>
                (
                    (await server.clients.db.read(
                        'SELECT `user_id` FROM `test_guarded_record` WHERE `user_id` = ?',
                        [userId],
                    )) as unknown[]
                ).length;
            const recording = (userId: number) => ({
                lockFirst: [],
                recordIfWritten: (where: {
                    sql: string;
                    values: readonly unknown[];
                }) => ({
                    statement:
                        'INSERT INTO `test_guarded_record` (`user_id`) ' +
                        `SELECT ? FROM \`user\` WHERE ${where.sql}`,
                    values: [userId, ...where.values],
                }),
            });
            beforeAll(async () => {
                await server.clients.db.write(
                    'CREATE TABLE IF NOT EXISTS `test_guarded_record` (`user_id` INTEGER)',
                );
            });

            it('records a claimed suspension once, and none that is refused', async () => {
                const user = await makeUser();
                const claim = (extra = {}) =>
                    server.stores.user.claimSuspension(user.id, {
                        reason: 'phishing',
                        ...recording(user.id),
                        ...extra,
                    });
                expect(
                    await claim({ onlyIf: { sql: '1 = 0', values: [] } }),
                ).toBe(false);
                expect(await rows(user.id)).toBe(0);
                expect(await claim()).toBe(true);
                expect(await claim()).toBe(false);
                expect(await rows(user.id)).toBe(1);
            });

            it('holds a suspension made for another reason, once', async () => {
                const user = await makeUser();
                const hold = (extra = {}) =>
                    server.stores.user.holdSuspension(user.id, 'heldHere', {
                        exceptReason: 'ours',
                        ...recording(user.id),
                        ...extra,
                    });
                // Active: nothing to hold.
                expect(await hold()).toBe(false);
                await server.stores.user.claimSuspension(user.id, {
                    reason: 'ours',
                });
                expect(await hold()).toBe(false);
                await server.stores.user.update(user.id, {
                    suspended_reason: 'phishing',
                });
                expect(
                    await hold({ onlyIf: { sql: '1 = 0', values: [] } }),
                ).toBe(false);
                expect(await hold()).toBe(true);
                expect(await hold()).toBe(false);
                expect(await rows(user.id)).toBe(1);
                const row = await server.stores.user.getById(user.id);
                expect(row?.metadata?.heldHere).toBe(true);
            });
        });

        it('holds an account that is being deleted suspended', async () => {
            const user = await makeUser();
            const retire = () =>
                server.stores.user.update(user.id, {
                    suspended: true,
                    suspended_at: 1,
                    suspended_reason: 'pending_deletion',
                });
            await retire();

            await expect(
                server.stores.user.update(user.id, {
                    suspended: false,
                    suspended_at: null,
                    suspended_reason: null,
                }),
            ).rejects.toMatchObject({ statusCode: 409 });
            await expect(
                server.stores.user.update(user.id, {
                    suspended_reason: 'phishing',
                }),
            ).rejects.toMatchObject({ statusCode: 409 });
            expect(
                await server.stores.user.claimSuspension(user.id, {
                    reason: 'other',
                    replaceable: ['pending_deletion'],
                }),
            ).toBe(false);
            // Retiring it again is fine, and so is any other column.
            await retire();
            await server.stores.user.update(user.id, { last_activity_ts: 5 });

            const row = await server.stores.user.getById(user.id, {
                force: true,
            });
            expect(row).toMatchObject({ suspended_reason: 'pending_deletion' });
            expect(row?.suspended).toBeTruthy();
        });

        it('flips the developer incentive approval only when it changes', async () => {
            const user = await makeUser();
            await server.stores.user.getById(user.id);
            const flip = (on: boolean) =>
                server.stores.user.setDevIncentiveApproval(user.id, on);

            expect(await flip(false)).toBe(false);
            expect(await flip(true)).toBe(true);
            expect(await flip(true)).toBe(false);
            expect(
                (await server.stores.user.getById(user.id))
                    ?.dev_approved_for_incentive_program,
            ).toBeTruthy();
            expect(await flip(false)).toBe(true);
        });
    });

    it('countOthersByPhone excludes the caller and ignores unusable input', async () => {
        const phone = `+1415555${Math.floor(1000 + Math.random() * 9000)}`;
        const a = await makeUser();
        const b = await makeUser();
        await server.stores.user.update(a.id, { phone });
        await server.stores.user.update(b.id, { phone });

        expect(await server.stores.user.countOthersByPhone(phone, a.id)).toBe(
            1,
        );
        expect(await server.stores.user.countOthersByPhone('', a.id)).toBe(0);
        expect(
            await server.stores.user.countOthersByPhone('☎️12345', a.id),
        ).toBe(0);
    });

    it('short-circuits identifying lookups whose value the column cannot hold', async () => {
        const db = server.clients.db;
        const reads = [
            vi.spyOn(db, 'read'),
            vi.spyOn(db, 'pread'),
            vi.spyOn(db, 'tryHardRead'),
        ];
        // `username` is ascii, so a latin1 letter is already out.
        for (const username of ['用户', 'm\u00e1genta', 'a\u0080'])
            expect(await server.stores.user.getByUsername(username)).toBeNull();
        for (const email of ['用户@test.local', 'a\u0085b@test.local'])
            expect(await server.stores.user.getByEmail(email)).toBeNull();
        expect(await server.stores.user.getByUuid('用户')).toBeNull();
        for (const spy of reads) {
            expect(spy).not.toHaveBeenCalled();
            spy.mockRestore();
        }
    });

    it('still looks up an address with latin1 letters', async () => {
        expect(
            await server.stores.user.getByEmail('jos\u00e9-nobody@test.local'),
        ).toBeNull();
        const user = await makeUser();
        expect((await server.stores.user.getByEmail(user.email))?.id).toBe(
            user.id,
        );
    });

    it('matches no row on a text column for a value that is not a string', async () => {
        const user = await makeUser();
        const lookups: unknown[] = [
            ['a', 'b'],
            [user.username],
            { username: 1 },
            { email: user.email },
            null,
            undefined,
            true,
            0,
            1,
        ];
        // MySQL would cast the column for a number, so none may reach it.
        const db = server.clients.db;
        const reads = [
            vi.spyOn(db, 'read'),
            vi.spyOn(db, 'pread'),
            vi.spyOn(db, 'tryHardRead'),
        ];
        for (const value of lookups) {
            expect(
                await server.stores.user.getByUsername(value as never),
            ).toBeNull();
            expect(
                await server.stores.user.getByEmail(value as never),
            ).toBeNull();
            expect(
                await server.stores.user.getByProperty('uuid', value),
            ).toBeNull();
        }
        for (const spy of reads) {
            expect(spy).not.toHaveBeenCalled();
            spy.mockRestore();
        }
        // Real lookups still resolve, `id` by number.
        expect(
            (await server.stores.user.getByUsername(user.username))?.id,
        ).toBe(user.id);
        expect((await server.stores.user.getById(user.id))?.uuid).toBe(
            user.uuid,
        );
    });

    it('refuses to write a non-latin1 value into a latin1 column', async () => {
        const user = await makeUser();
        await expect(
            server.stores.user.update(user.id, { username: '用户' }),
        ).rejects.toMatchObject({ code: 'userFieldNotLatin1' });
        await expect(
            server.stores.user.update(user.id, { username: 'm\u00e1genta' }),
        ).rejects.toMatchObject({ code: 'userFieldNotLatin1' });
        // Columns outside the latin1 set are unaffected.
        await expect(
            server.stores.user.update(user.id, {
                taskbar_items: '日本語',
            } as never),
        ).resolves.toBeUndefined();
    });

    it('ignores an update with no fields', async () => {
        const user = await makeUser();
        await expect(
            server.stores.user.update(user.id, {}),
        ).resolves.toBeUndefined();
    });

    it('getSuspendedByIds reads the primary, not a cached row', async () => {
        const active = await makeUser();
        const suspended = await makeUser();
        // Warm the cache, then suspend behind the store's back.
        await server.stores.user.getById(suspended.id);
        await server.clients.db.write(
            'UPDATE `user` SET `suspended` = 1 WHERE `id` = ?',
            [suspended.id],
        );

        const found = await server.stores.user.getSuspendedByIds([
            active.id,
            suspended.id,
            suspended.id,
            999_999_999,
            'not-a-number' as unknown as number,
        ]);

        expect(found).toEqual(
            new Map([
                [active.id, false],
                [suspended.id, true],
            ]),
        );
        // The cached copy still predates the suspension.
        expect(
            (await server.stores.user.getById(suspended.id))?.suspended,
        ).not.toBe(true);
    });

    it('getSuspendedByIds tolerates empty and non-array input', async () => {
        expect((await server.stores.user.getSuspendedByIds([])).size).toBe(0);
        expect(
            (await server.stores.user.getSuspendedByIds(null as never)).size,
        ).toBe(0);
    });

    it('consumes a recovery code once and keeps the others', async () => {
        const user = await makeUser();
        await server.stores.user.update(user.id, {
            otp_recovery_codes: 'hash-a,hash-b,hash-c',
        });

        expect(
            await server.stores.user.consumeOtpRecoveryCode(user.id, 'hash-b'),
        ).toBe(true);
        expect(
            (await server.stores.user.getById(user.id, { force: true }))
                ?.otp_recovery_codes,
        ).toBe('hash-a,hash-c');

        // Already spent, never issued.
        expect(
            await server.stores.user.consumeOtpRecoveryCode(user.id, 'hash-b'),
        ).toBe(false);
        expect(
            await server.stores.user.consumeOtpRecoveryCode(user.id, 'hash-z'),
        ).toBe(false);
        expect(
            (await server.stores.user.getById(user.id, { force: true }))
                ?.otp_recovery_codes,
        ).toBe('hash-a,hash-c');
    });

    it('consumes no recovery code for an account without any, or a missing one', async () => {
        const user = await makeUser();
        expect(
            await server.stores.user.consumeOtpRecoveryCode(user.id, 'hash-a'),
        ).toBe(false);
        expect(
            await server.stores.user.consumeOtpRecoveryCode(
                999_999_999,
                'hash-a',
            ),
        ).toBe(false);
    });

    it('confirmEmailIfCurrent confirms only the address it was given, dropping the password', async () => {
        const user = await makeUser({ password: 'hashed' });
        expect(
            await server.stores.user.confirmEmailIfCurrent(
                user.id,
                'moved@test.local',
                { dropPassword: true },
            ),
        ).toBe(false);
        expect(
            await server.stores.user.getById(user.id, { force: true }),
        ).toMatchObject({ email_confirmed: false, password: 'hashed' });

        expect(
            await server.stores.user.confirmEmailIfCurrent(
                user.id,
                user.email!,
                { dropPassword: true },
            ),
        ).toBe(true);
        expect(
            await server.stores.user.getById(user.id, { force: true }),
        ).toMatchObject({ email_confirmed: true, password: null });
    });

    it('markForDeletion suspends the account only while it is the one expected', async () => {
        const user = await makeUser({ password: 'hashed' });
        for (const expected of [
            { uuid: uuidv4(), password: 'hashed' },
            { uuid: user.uuid, password: 'other' },
            { uuid: user.uuid, password: null },
        ])
            expect(
                await server.stores.user.markForDeletion(user.id, expected),
            ).toBe(false);
        expect(
            (await server.stores.user.getById(user.id, { force: true }))
                ?.suspended,
        ).toBeFalsy();
        expect(
            await server.stores.user.markForDeletion(user.id, {
                uuid: user.uuid,
                password: 'hashed',
            }),
        ).toBe(true);
        expect(
            await server.stores.user.getById(user.id, { force: true }),
        ).toMatchObject({
            suspended: true,
            suspended_reason: 'pending_deletion',
        });
    });

    it('retargetUnconfirmedEmail never leaves a confirmed account without a password claimable', async () => {
        const target = {
            email: 'next@test.local',
            cleanEmail: 'next@test.local',
            code: null,
            token: null,
        };
        const passwordless = await makeUser({ email: null });
        await server.stores.user.update(passwordless.id, {
            email_confirmed: 1,
        });
        expect(
            await server.stores.user.retargetUnconfirmedEmail(
                passwordless.id,
                target,
            ),
        ).toBe(false);

        const withPassword = await makeUser({
            email: null,
            password: 'hashed',
        });
        await server.stores.user.update(withPassword.id, {
            email_confirmed: 1,
        });
        expect(
            await server.stores.user.retargetUnconfirmedEmail(
                withPassword.id,
                target,
            ),
        ).toBe(true);
    });

    it('markDeletedById tombstones every key the cached copy names', async () => {
        const user = await makeUser();
        const redis = server.clients.redis;
        await server.stores.user.getByUsername(user.username);
        expect(await redis.get(`users:id:${user.id}`)).not.toBeNull();

        await server.stores.user.markDeletedById(user.id);

        expect(await redis.get(`users:id:${user.id}`)).toBeNull();
        expect(await redis.get(`users:username:${user.username}`)).toBeNull();
        expect(await redis.get(`users:id:${user.id}:deleted`)).not.toBeNull();
        expect(
            await redis.get(`users:username:${user.username}:deleted`),
        ).not.toBeNull();
    });

    it('markDeletedById tombstones the id key when nothing is cached', async () => {
        const redis = server.clients.redis;
        const id = 987_654_321;
        expect(await redis.get(`users:id:${id}`)).toBeNull();

        await server.stores.user.markDeletedById(id);

        expect(await redis.get(`users:id:${id}:deleted`)).not.toBeNull();
    });

    it('deleteById removes the row and tombstones the keys the row names', async () => {
        const user = await makeUser();
        const redis = server.clients.redis;

        await server.stores.user.deleteById(user.id, user);

        expect(
            await server.stores.user.getById(user.id, { force: true }),
        ).toBeNull();
        expect(
            await redis.get(`users:username:${user.username}:deleted`),
        ).not.toBeNull();
    });

    describe('referral codes', () => {
        it('claims a code once and resolves it back to the account', async () => {
            const user = await makeUser();
            expect(user.referral_code ?? null).toBeNull();

            expect(
                await server.stores.user.claimReferralCode(user.id, 'ABCD1234'),
            ).toBe(true);
            expect(
                (await server.stores.user.getById(user.id))?.referral_code,
            ).toBe('ABCD1234');

            const resolved =
                await server.stores.user.getByReferralCode('ABCD1234');
            expect(resolved?.id).toBe(user.id);
        });

        it('refuses a second claim, so a shared code cannot be replaced', async () => {
            const user = await makeUser();
            await server.stores.user.claimReferralCode(user.id, 'FIRST123');

            expect(
                await server.stores.user.claimReferralCode(user.id, 'SECOND12'),
            ).toBe(false);
            expect(
                (await server.stores.user.getById(user.id))?.referral_code,
            ).toBe('FIRST123');
            expect(
                await server.stores.user.getByReferralCode('SECOND12'),
            ).toBeNull();
        });

        it('lets the database reject a code another account already holds', async () => {
            const first = await makeUser();
            const second = await makeUser();
            await server.stores.user.claimReferralCode(first.id, 'TAKEN123');

            await expect(
                server.stores.user.claimReferralCode(second.id, 'TAKEN123'),
            ).rejects.toMatchObject({
                code: expect.stringContaining('SQLITE_CONSTRAINT'),
            });
            expect(
                (await server.stores.user.getByReferralCode('TAKEN123'))?.id,
            ).toBe(first.id);
        });

        it('resolves a code however it was typed, and rejects non-codes', async () => {
            const user = await makeUser();
            await server.stores.user.claimReferralCode(user.id, 'MIXED123');

            for (const typed of ['mixed123', 'MiXeD123', '  mixed123  ']) {
                expect(
                    (await server.stores.user.getByReferralCode(typed))?.id,
                ).toBe(user.id);
            }
            // Never reaches the DB, so a code-shaped injection can't either.
            expect(
                await server.stores.user.getByReferralCode("' OR 1=1 --"),
            ).toBeNull();
        });

        it('stops resolving a code the account no longer holds', async () => {
            const user = await makeUser();
            await server.stores.user.claimReferralCode(user.id, 'OLDCODE1');
            // Warm the cache under the code's key.
            expect(
                (await server.stores.user.getByReferralCode('OLDCODE1'))?.id,
            ).toBe(user.id);

            await server.stores.user.update(user.id, {
                referral_code: 'NEWCODE1',
            });

            expect(
                await server.stores.user.getByReferralCode('OLDCODE1'),
            ).toBeNull();
            expect(
                (await server.stores.user.getByReferralCode('NEWCODE1'))?.id,
            ).toBe(user.id);
        });

        it('allows any number of accounts without a code', async () => {
            const first = await makeUser();
            const second = await makeUser();
            expect(
                (await server.stores.user.getById(first.id))?.referral_code,
            ).toBeNull();
            expect(
                (await server.stores.user.getById(second.id))?.referral_code,
            ).toBeNull();
        });
    });

    it('normalizes a corrupt metadata column to an empty object', async () => {
        const user = await makeUser();
        await server.clients.db.write(
            'UPDATE `user` SET `metadata` = ? WHERE `id` = ?',
            ['{not json', user.id],
        );
        await server.stores.user.invalidateById(user.id);

        expect((await server.stores.user.getById(user.id))?.metadata).toEqual(
            {},
        );
    });
});

describe('UserStore address lookups under a folding collation', () => {
    let server: PuterServer;

    beforeAll(async () => {
        server = await setupTestServer();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    /**
     * Have the database match `typed` to rows holding `stored`, the way MySQL's
     * accent- and case-insensitive collations do. sqlite compares bytes.
     */
    const foldOnto = (typed: string, stored: string) => {
        const db = server.clients.db;
        const fold = (params: unknown[] = []) =>
            params.map((p) => (p === typed ? stored : p));
        const realRead = db.read.bind(db);
        const realPread = db.pread.bind(db);
        const realWrite = db.write.bind(db);
        const read = vi
            .spyOn(db, 'read')
            .mockImplementation((q, p) => realRead(q, fold(p)));
        const pread = vi
            .spyOn(db, 'pread')
            .mockImplementation((q, p) => realPread(q, fold(p)));
        const write = vi
            .spyOn(db, 'write')
            .mockImplementation((q, p) => realWrite(q, fold(p)));
        return () => {
            read.mockRestore();
            pread.mockRestore();
            write.mockRestore();
        };
    };

    const makeOwner = async (email: string) =>
        server.stores.user.create({
            username: `ua-${Math.random().toString(36).slice(2, 10)}`,
            uuid: uuidv4(),
            password: 'hashed',
            email,
            clean_email: cleanEmail(email),
            email_confirmed: true,
        });

    it('does not resolve an address to an accent variant of it', async () => {
        const local = `x${Math.random().toString(36).slice(2, 10)}`;
        await makeOwner(`${local}@exámple.org`);
        const typed = `${local}@example.org`;

        const restore = foldOnto(typed, `${local}@exámple.org`);
        try {
            expect(
                await server.stores.user.getByEmail(typed, { cached: false }),
            ).toBeNull();
            expect(await server.stores.user.findEmailOwner(typed)).toBeNull();
            expect(await server.stores.user.getByCleanEmail(typed)).toBeNull();
        } finally {
            restore();
        }
    });

    it('still resolves an address typed in another case', async () => {
        const local = `x${Math.random().toString(36).slice(2, 10)}`;
        const owner = await makeOwner(`${local}@exámple.org`);
        const typed = `${local.toUpperCase()}@EXÁMPLE.ORG`;

        const restore = foldOnto(typed, `${local}@exámple.org`);
        try {
            expect(
                (await server.stores.user.getByEmail(typed, { cached: false }))
                    ?.id,
            ).toBe(owner.id);
            expect((await server.stores.user.findEmailOwner(typed))?.id).toBe(
                owner.id,
            );
        } finally {
            restore();
        }
    });

    it('leaves an accent variant alone when an address is taken', async () => {
        const local = `x${Math.random().toString(36).slice(2, 10)}`;
        const twin = await makeOwner(`${local}@exámple.org`);
        const taker = await server.stores.user.create({
            username: `ut-${Math.random().toString(36).slice(2, 10)}`,
            uuid: uuidv4(),
            password: null,
            email: null,
        });
        const typed = `${local}@example.org`;

        const restore = foldOnto(typed, `${local}@exámple.org`);
        try {
            expect(
                await server.stores.user.listEmailHolders(typed, taker.id),
            ).toEqual([]);
        } finally {
            restore();
        }

        const after = await server.stores.user.getById(twin.id, {
            force: true,
        });
        expect(after?.email).toBe(`${local}@exámple.org`);
        expect(after?.email_confirmed).toBe(true);
    });
});

describe('UserStore deleted-row tombstones', () => {
    let server: PuterServer;

    beforeAll(async () => {
        server = await setupTestServer();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const makeUser = async () => {
        const username = `tomb-${Math.random().toString(36).slice(2, 10)}`;
        return server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
        });
    };

    it('does not let a lagging replica cache a deleted user back', async () => {
        const user = await makeUser();
        const redis = server.clients.redis;
        await server.stores.user.getByUsername(user.username);
        expect(
            await redis.get(`users:username:${user.username}`),
        ).not.toBeNull();

        await server.services.userAccount.cascadeDelete(user.id);

        // Replica that hasn't applied the delete yet; the primary has.
        const readSpy = vi
            .spyOn(server.clients.db, 'tryHardRead')
            .mockResolvedValue([user as unknown as Record<string, unknown>]);
        const preadSpy = vi
            .spyOn(server.clients.db, 'pread')
            .mockResolvedValue([]);
        let found;
        try {
            found = await server.stores.user.getByUsername(user.username);
        } finally {
            readSpy.mockRestore();
            preadSpy.mockRestore();
        }

        expect(found).toBeNull();
        expect(await redis.get(`users:username:${user.username}`)).toBeNull();
        expect(await redis.get(`users:id:${user.id}`)).toBeNull();
    });
});
