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

/**
 * Cross-user key-value shares against the real grant machinery.
 *
 * The unit suite drives the resolver with handles as data; this pins what only
 * the wiring can get wrong — that minting issues a grant the permission service
 * actually answers, that prefix implication reaches a deeper key without a rule
 * of its own, and that a write through the key-value driver reaches somebody
 * who is not the person who made it.
 */

import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    EVENTS_COALESCE_WINDOW_MS,
    EVENTS_KV_HANDLE_LIMIT,
    EVENTS_KV_HANDLES_PER_APP,
    EVENTS_KV_HANDLES_PER_HOLDER,
    EVENTS_KV_HANDLES_PER_USER,
} from './limits.js';
import { makeActor, type Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import { KV_GLOBAL_APP_KEY } from '../../stores/systemKv/SystemKVStore.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
} from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import { DEFAULT_FREE_SUBSCRIPTION } from '../metering/consts.js';
import type { DeliveryEnvelope } from './EventsService.js';
import { kvSharePermission } from '../kvShare/kvShares.js';
import { seedKvShareHandles } from '../kvShare/kvShareTestUtil.js';
import { MATCH_PATTERN_MAX_LENGTH } from './matcher.js';
import { isKvHandleId, kvAnchorToken } from './subjects.js';

const BOOT_TIMEOUT_MS = 120_000;
const SOCKET_ID = 'kv-handle-socket';
const TABLE = 'event_subscriptions';
const PREFIX = 'workspace:abc:';
/** Long enough that anything composed onto it passes the indexed-prefix cap. */
const LONG_PREFIX = `workspace:${'a'.repeat(150)}:`;

interface TestUser {
    actor: Actor;
    username: string;
    id: number;
    uuid: string;
}

let env: PuterTestEnv;
let owner: TestUser;
let guest: TestUser;
let stranger: TestUser;
let delivered: DeliveryEnvelope[];

const events = () => env.server.services.events;
const shares = () => env.server.services.kvShare;

const settled = (count = 1) =>
    vi.waitFor(() => expect(delivered.length).toBeGreaterThanOrEqual(count), {
        timeout: EVENTS_COALESCE_WINDOW_MS * 12,
        interval: 25,
    });

const quiet = () =>
    new Promise((resolve) =>
        setTimeout(resolve, EVENTS_COALESCE_WINDOW_MS * 3),
    );

const userFor = async (username: string): Promise<TestUser> => {
    const row = await env.server.stores.user.getByUsername(username);
    return {
        actor: makeActor({ user: row as never }),
        username,
        id: row!.id,
        uuid: row!.uuid as string,
    };
};

/** `kv.set` as the owner makes it: through the driver, as themselves. */
const ownerWrites = (key: string, value: unknown): Promise<unknown> =>
    runWithContext({ actor: owner.actor }, () =>
        env.server.drivers.kvStore.set({ key, value }),
    );

const mint = (
    {
        granteeUsername = guest.username,
        ...request
    }: Record<string, unknown> = {},
    actor: Actor = owner.actor,
) =>
    shares().mintKvHandle(
        actor,
        {
            prefix: PREFIX,
            ...request,
            recipient: { username: granteeUsername as string },
        },
        { defaultAccess: 'watch' },
    );

/** An app row under a fresh uid, since a share may only name an app that exists. */
const registerApp = async (
    on: PuterTestEnv = env,
    ownerUserId: number = owner.id,
): Promise<string> => {
    const uid = `app-${uuidv4()}`;
    await on.server.clients.db.write(
        'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
        [uid, uid, uid, `https://${uid}.example/`, ownerUserId],
    );
    return uid;
};

const clearRows = async () => {
    await env.server.clients.db.write(`DELETE FROM \`${TABLE}\``, []);
    for (const id of [owner.id, guest.id, stranger.id]) {
        await events().reapSocket(id, SOCKET_ID);
        events().invalidateUser(id);
        await env.server.stores.eventSubscription.markRegionCold(id);
        await env.server.stores.durableSubscription.warmRegion(id);
    }
    delivered.length = 0;
};

beforeAll(async () => {
    env = await setupPuterTestEnv({
        events: { enabled: true, kvHandles: true },
        // Seeded accounts carry no email, which the plan machinery reads as a
        // temporary account — and a temporary account holds no durable rows.
        unlimitedMetering: true,
    } as IConfig);

    const strangerName = `kv-stranger-${uuidv4().slice(0, 8)}`;
    await createTestUser(env.server, {
        username: strangerName,
        password: 'pw-test-1234',
    });

    owner = await userFor(env.users.user.username);
    guest = await userFor(env.users.other.username);
    stranger = await userFor(strangerName);

    delivered = [];
    events().onDelivered = (envelope) => delivered.push(envelope);
}, BOOT_TIMEOUT_MS);

afterAll(async () => {
    await env?.shutdown();
});

describe('minting a handle', () => {
    it('returns an opaque name for the region and nothing else', async () => {
        const minted = await mint();

        expect(isKvHandleId(minted.handle)).toBe(true);
        expect(minted).toMatchObject({
            handle: minted.handle,
            prefix: PREFIX,
            access: 'watch',
            holderUsername: guest.username,
        });
        const wire = JSON.stringify(minted);
        expect(wire).not.toContain(owner.uuid);
        expect(wire).not.toContain(owner.username);
    });

    it('issues a grant the permission service answers, prefix and all', async () => {
        await mint();
        const permission = kvSharePermission(owner.uuid, 'os-global', PREFIX);

        await expect(
            env.server.services.permission.check(guest.actor, permission),
        ).resolves.toBe(true);
        // Prefix implication: the grant on the region answers a key beneath it
        // with no rule of its own.
        await expect(
            env.server.services.permission.check(
                guest.actor,
                kvSharePermission(
                    owner.uuid,
                    'os-global',
                    `${PREFIX}messages:1`,
                ),
            ),
        ).resolves.toBe(true);
        await expect(
            env.server.services.permission.check(stranger.actor, permission),
        ).resolves.toBe(false);
    });

    it('never answers a parent check from a grant on its child', async () => {
        // The mirror image of prefix implication: holding only the deeper
        // grant must not satisfy a check on the shallower path it sits under.
        // Disjoint from `PREFIX` (which other tests in this file grant
        // broadly), so no earlier grant already covers the parent by nesting
        // under it.
        const parent = 'probe-parent-check:';
        await mint({ prefix: `${parent}child:` });

        await expect(
            env.server.services.permission.check(
                guest.actor,
                kvSharePermission(owner.uuid, 'os-global', parent),
            ),
        ).resolves.toBe(false);
    });

    it('hands back the existing handle for a region already minted to the same grantee', async () => {
        const prefix = 'idempotent-probe:';
        const first = await mint({ prefix });
        const second = await mint({ prefix });

        expect(second).toEqual(first);

        const rows = await env.server.clients.db.pread(
            'SELECT `handle` FROM `kv_share_handles` ' +
                'WHERE `owner_user_id` = ? AND `key_prefix` = ? AND `revoked_at` IS NULL',
            [owner.id, prefix],
        );
        expect(rows).toHaveLength(1);

        // Still one grant row, not a second one over the same permission —
        // which is the whole reason two handles must never point at it.
        const permRows = await env.server.clients.db.pread(
            'SELECT `holder_user_id` FROM `user_to_user_permissions` WHERE `permission` = ?',
            [kvSharePermission(owner.uuid, 'os-global', prefix)],
        );
        expect(permRows).toHaveLength(1);
    });

    it('refuses to share with yourself', async () => {
        await expect(
            mint({ granteeUsername: owner.username }),
        ).rejects.toMatchObject({ legacyCode: 'bad_request' });
    });

    it('refuses a grantee nobody has', async () => {
        await expect(
            mint({ granteeUsername: 'nobody-by-that-name' }),
        ).rejects.toMatchObject({ legacyCode: 'subject_does_not_exist' });
    });

    it('refuses the whole namespace', async () => {
        await expect(mint({ prefix: '' })).rejects.toMatchObject({
            legacyCode: 'invalid_kv_share_prefix',
        });
    });

    it('refuses a namespace longer than the column that stores it', async () => {
        await expect(mint({ appUid: 'a'.repeat(41) })).rejects.toMatchObject({
            statusCode: 400,
        });
    });

    it('refuses a prefix with an empty key segment', async () => {
        // Normalizing would grant `probe:gap:` — a region other than the one
        // asked for.
        await expect(mint({ prefix: 'probe::gap:' })).rejects.toMatchObject({
            legacyCode: 'invalid_kv_share_prefix',
        });
    });

    // Seeded rows go to `stranger`, so the per-holder cap on `guest` is not
    // what trips.
    const seedForStranger = (count: number, appUid: (i: number) => string) =>
        seedKvShareHandles(env.server, {
            ownerUserId: owner.id,
            ownerUuid: owner.uuid,
            granteeUserId: stranger.id,
            count,
            appUid,
        });

    it('stops at the number of handles one account may hold out', async () => {
        try {
            const { total: live } =
                await env.server.stores.kvShareHandle.countLiveForOwner(
                    owner.id,
                );
            // Rotate namespaces so the per-account cap is what trips.
            const spread = EVENTS_KV_HANDLES_PER_APP.limit - 1;
            await seedForStranger(
                EVENTS_KV_HANDLES_PER_USER.limit - live,
                (i) => `app-ceiling-${Math.floor(i / spread)}`,
            );

            await expect(
                mint({ prefix: 'over:the:line:' }),
            ).rejects.toMatchObject({
                legacyCode: 'events_kv_handle_limit_reached',
                message: expect.stringContaining('at a time'),
            });

            // Retiring one frees a slot: the ceiling counts live handles.
            await env.server.clients.db.write(
                'UPDATE `kv_share_handles` SET `revoked_at` = ? WHERE `id` = ' +
                    '(SELECT MIN(`id`) FROM `kv_share_handles` WHERE `grantee_user_id` = ?)',
                [Math.floor(Date.now() / 1000), stranger.id],
            );
            await expect(mint({ prefix: 'over:the:line:' })).resolves.toEqual(
                expect.objectContaining({ prefix: 'over:the:line:' }),
            );
        } finally {
            await env.server.clients.db.write(
                'DELETE FROM `kv_share_handles` WHERE `owner_user_id` = ?',
                [owner.id],
            );
        }
    });

    it('refuses a full namespace and leaves room in another', async () => {
        const namespace = await registerApp();
        const another = await registerApp();
        try {
            await seedForStranger(
                EVENTS_KV_HANDLES_PER_APP.limit,
                () => namespace,
            );

            await expect(
                mint({ appUid: namespace, prefix: 'over:the:app:' }),
            ).rejects.toMatchObject({
                legacyCode: 'events_kv_handle_limit_reached',
                message: expect.stringContaining('for one account'),
            });
            await expect(
                mint({ appUid: another, prefix: 'still:room:' }),
            ).resolves.toMatchObject({ appUid: another });
        } finally {
            await env.server.clients.db.write(
                'DELETE FROM `kv_share_handles` WHERE `owner_user_id` = ? AND `app_uid` IN (?, ?)',
                [owner.id, namespace, another],
            );
        }
    });

    it('hands back an existing handle at the cap, taking no slot', async () => {
        const namespace = await registerApp();
        const prefix = 'idempotent:cap:';
        try {
            const first = await mint({ appUid: namespace, prefix });
            await seedForStranger(
                EVENTS_KV_HANDLES_PER_APP.limit - 1,
                () => namespace,
            );

            const before = (
                await env.server.stores.kvShareHandle.countLiveForOwner(
                    owner.id,
                    namespace,
                )
            ).forApp;
            expect(before).toBe(EVENTS_KV_HANDLES_PER_APP.limit);

            await expect(
                mint({ appUid: namespace, prefix }),
            ).resolves.toEqual(first);

            const after = (
                await env.server.stores.kvShareHandle.countLiveForOwner(
                    owner.id,
                    namespace,
                )
            ).forApp;
            expect(after).toBe(before);

            await expect(
                mint({ appUid: namespace, prefix: 'idempotent:cap:other:' }),
            ).rejects.toMatchObject({
                legacyCode: 'events_kv_handle_limit_reached',
            });
        } finally {
            await env.server.clients.db.write(
                'DELETE FROM `kv_share_handles` WHERE `owner_user_id` = ? AND `app_uid` = ?',
                [owner.id, namespace],
            );
        }
    });

    it('stops at the number of handles one owner holds out to one holder', async () => {
        const prefix = 'pair:existing:';
        try {
            const first = await mint({ prefix });
            await seedKvShareHandles(env.server, {
                ownerUserId: owner.id,
                ownerUuid: owner.uuid,
                granteeUserId: guest.id,
                count: EVENTS_KV_HANDLES_PER_HOLDER - 1,
                appUid: () => KV_GLOBAL_APP_KEY,
            });
            expect(
                await env.server.stores.kvShareHandle.countLiveForOwnerAndGrantee(
                    owner.id,
                    guest.id,
                ),
            ).toBe(EVENTS_KV_HANDLES_PER_HOLDER);

            await expect(mint({ prefix: 'pair:over:' })).rejects.toMatchObject(
                {
                    legacyCode: 'events_kv_handle_limit_reached',
                    message: expect.stringContaining('to one user'),
                },
            );
            // Minting the same region again takes no slot, so it isn't refused.
            await expect(mint({ prefix })).resolves.toEqual(first);
            // Another holder has a cap of their own.
            await expect(
                mint({ prefix: 'pair:over:', granteeUsername: stranger.username }),
            ).resolves.toMatchObject({ holderUsername: stranger.username });
        } finally {
            await env.server.clients.db.write(
                'DELETE FROM `kv_share_handles` WHERE `owner_user_id` = ?',
                [owner.id],
            );
        }
    });

    it('refuses an app its user has not delegated the region to', async () => {
        const uid = `app-${uuidv4()}`;
        await env.server.clients.db.write(
            'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
            [uid, uid, uid, `https://${uid}.example/`, owner.id],
        );
        const app = await env.server.stores.app.getByUid(uid);
        const appActor = makeActor({
            user: owner.actor.user as never,
            app: { uid, id: app!.id },
        });

        await expect(mint({}, appActor)).rejects.toMatchObject({
            legacyCode: 'events_kv_handle_not_delegated',
        });
    });
});

describe('subscribing through a handle', () => {
    it('anchors where the owner`s own subject would', async () => {
        await clearRows();
        const { handle } = await mint();

        const guestSub = (
            await events().subscribe(guest.actor, SOCKET_ID, {
                subject: `kv:${handle}:*`,
            })
        ).sub;
        const ownerSub = (
            await events().subscribe(owner.actor, SOCKET_ID, {
                subject: `kv:os-global:${PREFIX}*`,
            })
        ).sub;

        const [guestRow] =
            await env.server.stores.eventSubscription.listForSocket(
                guest.id,
                SOCKET_ID,
            );
        const [ownerRow] =
            await env.server.stores.eventSubscription.listForSocket(
                owner.id,
                SOCKET_ID,
            );

        expect(guestRow.subId).toBe(guestSub.subId);
        expect(ownerRow.subId).toBe(ownerSub.subId);
        expect(guestRow.token).toBe(ownerRow.token);
        expect(guestRow.token).toBe(
            kvAnchorToken(owner.uuid, 'os-global', PREFIX),
        );
        // Indexed under the owner: a write only knows whose namespace it hit.
        expect(guestRow.ownerUserId).toBe(owner.id);
    });

    it('names the handle as its own anchor on the wire, never the owner`s namespace or prefix', async () => {
        await clearRows();
        const { handle } = await mint();

        const guestSub = (
            await events().subscribe(guest.actor, SOCKET_ID, {
                subject: `kv:${handle}:*`,
            })
        ).sub;

        // The subscribe ack: what the caller sees the instant they subscribe.
        expect(guestSub.anchor).toEqual({ uid: handle, path: '' });
        expect(JSON.stringify(guestSub)).not.toContain(owner.uuid);
        expect(JSON.stringify(guestSub)).not.toContain('os-global');
        expect(JSON.stringify(guestSub)).not.toContain(PREFIX);
    });

    it('keeps the stored filter on the handle, whatever shape the grantee wrote', async () => {
        // The pattern is composed onto the granted prefix before it is stored,
        // so a `*` that is not delimiter-aligned leaves the owner's absolute
        // key layout in `match`. Re-based on the handle, as the anchor is.
        await clearRows();
        const { handle } = await mint();

        for (const pattern of ['messages*', 'a:b*', 'messages:*', '*']) {
            const sub = (
                await events().subscribe(guest.actor, SOCKET_ID, {
                    subject: `kv:${handle}:${pattern}`,
                })
            ).sub;

            expect(JSON.stringify(sub)).not.toContain(PREFIX);
            expect(JSON.stringify(sub)).not.toContain(owner.uuid);
            if (sub.match !== null) expect(sub.match).toBe(pattern);
            await clearRows();
        }
    });

    it('holds a pattern to its limit as the holder wrote it, whatever the prefix', async () => {
        await clearRows();
        const handles = [
            (await mint()).handle,
            (await mint({ prefix: LONG_PREFIX })).handle,
        ];
        const longest = `${'x'.repeat(MATCH_PATTERN_MAX_LENGTH - 1)}*`;
        const over = `${'x'.repeat(MATCH_PATTERN_MAX_LENGTH)}*`;

        for (const handle of handles) {
            await expect(
                events().subscribe(guest.actor, SOCKET_ID, {
                    subject: `kv:${handle}:${longest}`,
                }),
            ).resolves.toBeDefined();
            // The same refusal for both, naming only what the holder wrote.
            await expect(
                events().subscribe(guest.actor, SOCKET_ID, {
                    subject: `kv:${handle}:${over}`,
                }),
            ).rejects.toMatchObject({
                legacyCode: 'invalid_subject_pattern',
                message: `Match pattern exceeds ${MATCH_PATTERN_MAX_LENGTH} characters: ${over}`,
            });
        }
    });

    it('describes its filter the same way whatever the prefix', async () => {
        const handles = [
            (await mint()).handle,
            (await mint({ prefix: LONG_PREFIX })).handle,
        ];
        for (const pattern of ['messages:*', 'messages*', 'a:b:c:d:e:f']) {
            await clearRows();
            const views = [];
            for (const handle of handles) {
                const { sub } = await events().subscribe(
                    guest.actor,
                    SOCKET_ID,
                    { subject: `kv:${handle}:${pattern}` },
                );
                views.push(sub.match);
                await events().reapSocket(guest.id, SOCKET_ID);
            }
            expect(new Set(views).size).toBe(1);
        }
    });

    it('refuses a user the handle was not granted to', async () => {
        await clearRows();
        const { handle } = await mint();
        await expect(
            events().subscribe(stranger.actor, SOCKET_ID, {
                subject: `kv:${handle}:*`,
            }),
        ).rejects.toMatchObject({ legacyCode: 'subject_does_not_exist' });
    });

    it('refuses a handle nobody minted', async () => {
        await expect(
            events().subscribe(guest.actor, SOCKET_ID, {
                subject: `kv:kvh-${uuidv4()}:*`,
            }),
        ).rejects.toMatchObject({ legacyCode: 'subject_does_not_exist' });
    });
});

describe('a write in the shared region', () => {
    it('reaches the grantee`s session subscription', async () => {
        await clearRows();
        const { handle } = await mint();
        const { sub } = await events().subscribe(guest.actor, SOCKET_ID, {
            subject: `kv:${handle}:*`,
        });
        delivered.length = 0;

        await ownerWrites(`${PREFIX}messages:1`, { body: 'hello' });
        await settled();

        expect(delivered).toHaveLength(1);
        expect(delivered[0].subId).toBe(sub.subId);
        // Named the way the grantee addresses it: the handle is the granted
        // root, so the key is relative to it and the subject names the handle.
        expect(delivered[0].event).toMatchObject({
            subject: `kv:${handle}:messages:1`,
            key: 'messages:1',
            op: 'set',
            self: false,
        });
        expect(JSON.stringify(delivered[0])).not.toContain(PREFIX);
        expect(JSON.stringify(delivered[0])).not.toContain(owner.uuid);
    });

    it('reads every grantee`s account in one batch, and a revoked grantee still gets nothing', async () => {
        await clearRows();
        const guestHandle = (await mint()).handle;
        const strangerHandle = (
            await mint({ granteeUsername: stranger.username })
        ).handle;
        const guestSub = (
            await events().subscribe(guest.actor, SOCKET_ID, {
                subject: `kv:${guestHandle}:*`,
            })
        ).sub;
        const strangerSub = (
            await events().subscribe(stranger.actor, SOCKET_ID, {
                subject: `kv:${strangerHandle}:*`,
            })
        ).sub;
        delivered.length = 0;

        const users = env.server.stores.user;
        const batched = vi.spyOn(users, 'getByIds');
        try {
            await ownerWrites(`${PREFIX}messages:3`, 'both');
            await settled(2);
            expect(new Set(delivered.map((one) => one.subId))).toEqual(
                new Set([guestSub.subId, strangerSub.subId]),
            );
            expect(batched).toHaveBeenCalledWith(
                expect.arrayContaining([guest.id, stranger.id]),
            );

            await shares().revokeKvHandle(owner.actor, guestHandle);
            delivered.length = 0;
            await ownerWrites(`${PREFIX}messages:4`, 'one');
            await settled();
            await quiet();
            expect(delivered.map((one) => one.subId)).toEqual([
                strangerSub.subId,
            ]);
        } finally {
            batched.mockRestore();
        }
    });

    it('reaches a pattern that runs past the limit once composed onto the prefix', async () => {
        await clearRows();
        const { handle } = await mint({ prefix: LONG_PREFIX });
        const key = 'k'.repeat(200);
        const { sub } = await events().subscribe(guest.actor, SOCKET_ID, {
            subject: `kv:${handle}:${key}*`,
        });
        delivered.length = 0;

        await ownerWrites(`${LONG_PREFIX}${key}:1`, 1);
        await settled();

        expect(delivered[0]).toMatchObject({
            subId: sub.subId,
            event: { key: `${key}:1` },
        });
    });

    it('reaches a durable subscription, key after key', async () => {
        await clearRows();
        const { handle } = await mint();
        const { sub } = await events().subscribeDurable(guest.actor, {
            subject: `kv:${handle}:*`,
        });
        delivered.length = 0;

        await ownerWrites(`${PREFIX}messages:2`, { body: 'one' });
        await ownerWrites(`${PREFIX}title`, 'two');
        await settled(2);

        expect(delivered.map((one) => one.subId)).toEqual([
            sub.subId,
            sub.subId,
        ]);
    });

    it('withholds a private key from the grantee, value and all', async () => {
        await clearRows();
        const { handle } = await mint();
        const { sub } = await events().subscribe(guest.actor, SOCKET_ID, {
            subject: `kv:${handle}:*`,
            includeValue: true,
        });
        const ownerSub = (
            await events().subscribe(owner.actor, SOCKET_ID, {
                subject: `kv:os-global:${PREFIX}*`,
            })
        ).sub;
        delivered.length = 0;

        await runWithContext({ actor: owner.actor }, () =>
            env.server.drivers.kvStore.set({
                key: `${PREFIX}token`,
                value: 'secret',
                optConfig: { disableSharing: true },
            }),
        );
        // The owner's own row proves the write was dispatched.
        await vi.waitFor(
            () =>
                expect(
                    delivered.some((one) => one.subId === ownerSub.subId),
                ).toBe(true),
            { timeout: EVENTS_COALESCE_WINDOW_MS * 12, interval: 25 },
        );
        await quiet();
        expect(delivered.some((one) => one.subId === sub.subId)).toBe(false);

        delivered.length = 0;
        await ownerWrites(`${PREFIX}title`, 'hello');
        await vi.waitFor(
            () =>
                expect(delivered.some((one) => one.subId === sub.subId)).toBe(
                    true,
                ),
            { timeout: EVENTS_COALESCE_WINDOW_MS * 12, interval: 25 },
        );
        // A `watch` share carries keys only, whatever the subscription asked.
        const event = delivered.find((one) => one.subId === sub.subId)?.event;
        expect(event).toMatchObject({ key: 'title' });
        expect(event).not.toHaveProperty('value');
    });

    it('stays inside the region the handle was granted on', async () => {
        await clearRows();
        const { handle } = await mint();
        await events().subscribe(guest.actor, SOCKET_ID, {
            subject: `kv:${handle}:*`,
        });
        delivered.length = 0;

        await ownerWrites('workspace:other:messages:1', { body: 'nope' });
        await quiet();

        expect(delivered).toEqual([]);
    });

    it('drops delivery rather than leak the owner`s namespace and absolute key when a row`s stored grant does not cover the key its token matched', async () => {
        // A row this mis-scoped should never occur through the public surface —
        // this pins the defensive behavior for the day storage disagrees with
        // itself, rather than trusting a row that says it addresses one region
        // while checking a permission that covers a different one.
        await clearRows();
        const { handle } = await mint();
        await mint({ prefix: 'workspace:xyz:' });

        const { sub } = await events().subscribe(guest.actor, SOCKET_ID, {
            subject: `kv:${handle}:*`,
        });
        const [row] = await env.server.stores.eventSubscription.listForSocket(
            guest.id,
            SOCKET_ID,
        );
        const redisKey = `ev:t:{${owner.id}}:${row.token}`;
        const raw = await env.server.clients.redis.hget(redisKey, sub.subId);
        const tampered = {
            ...JSON.parse(raw as string),
            // A grant the guest genuinely holds, but over a region the token
            // this row is indexed under (`workspace:abc:`) does not name.
            permission: kvSharePermission(owner.uuid, 'os-global', 'workspace:xyz:'),
        };
        await env.server.clients.redis.hset(
            redisKey,
            sub.subId,
            JSON.stringify(tampered),
        );
        events().invalidateUser(owner.id);
        delivered.length = 0;

        await ownerWrites(`${PREFIX}messages:1`, { body: 'leak?' });
        await quiet();

        expect(delivered).toEqual([]);
    });
});

/**
 * The tiering the rest of this file opts out of. Seeded accounts carry no
 * email, which is exactly what the plan machinery reads as a temporary
 * account — so this block boots with plans left on and gives the account an
 * email when it wants to be a registered one.
 */
describe('what a plan lets an account hold', () => {
    let tiered: PuterTestEnv;
    let tieredUserId: number;
    let tieredUuid: string;
    // Seeded rows go to a third user, so the per-holder cap is not what trips.
    let thirdUserId: number;

    const mintTiered = async (
        prefix: string,
        appUid?: string,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
        const response = await fetch(
            new URL('/events/kv-handles', tiered.apiOrigin),
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${tiered.users.user.token}`,
                },
                body: JSON.stringify({
                    granteeUsername: tiered.users.other.username,
                    prefix,
                    ...(appUid ? { appUid } : {}),
                }),
            },
        );
        return {
            status: response.status,
            body: (await response.json()) as Record<string, unknown>,
        };
    };

    /**
     * Move the account between the plans the caps are written against: an
     * address on file is what tells them apart.
     */
    const setEmail = async (email: string | null) => {
        await tiered.server.stores.user.update(tieredUserId, { email });
        const user = await tiered.server.stores.user.getById(tieredUserId);
        tiered.server.services.metering.invalidateActorSubscription(
            user!.uuid,
        );
    };

    beforeAll(async () => {
        tiered = await setupPuterTestEnv({
            events: { enabled: true, kvHandles: true },
        } as IConfig);
        const user = await tiered.server.stores.user.getByUsername(
            tiered.users.user.username,
        );
        tieredUserId = user!.id;
        tieredUuid = user!.uuid as string;
        const thirdName = `kv-third-${uuidv4().slice(0, 8)}`;
        await createTestUser(tiered.server, {
            username: thirdName,
            password: 'pw-test-1234',
        });
        thirdUserId = (await tiered.server.stores.user.getByUsername(
            thirdName,
        ))!.id!;
    }, BOOT_TIMEOUT_MS);

    afterAll(async () => {
        await tiered?.shutdown();
    });

    it('refuses a temporary account outright — it holds no share handles', async () => {
        await setEmail(null);

        const refused = await mintTiered('tiered-temp-probe:');

        expect(refused.status).toBe(403);
        expect(refused.body.code).toBe('events_kv_handle_requires_account');
    });

    it('refuses one even where the region is already shared, so the idempotent answer cannot slip past', async () => {
        await setEmail(null);
        const prefix = 'tiered-temp-standing:';
        const grantee = await tiered.server.stores.user.getByUsername(
            tiered.users.other.username,
        );
        await tiered.server.stores.kvShareHandle.mint({
            ownerUserId: tieredUserId,
            granteeUserId: grantee!.id,
            appUid: KV_GLOBAL_APP_KEY,
            keyPrefix: prefix,
            permission: kvSharePermission(
                tieredUuid,
                KV_GLOBAL_APP_KEY,
                prefix,
            ),
        });

        const refused = await mintTiered(prefix);

        expect(refused.status).toBe(403);
        expect(refused.body.code).toBe('events_kv_handle_requires_account');
    });

    it('holds a free account to the free per-app cap, with room left in the account cap', async () => {
        await setEmail(`${tiered.users.user.username}@example.invalid`);
        const namespace = await registerApp(tiered, tieredUserId);
        const cap =
            EVENTS_KV_HANDLES_PER_APP.bySubscription[DEFAULT_FREE_SUBSCRIPTION];

        // Both servers in this file share the process-wide Redis mock, so this
        // user id's call budget already carries the other server's mints.
        await tiered.server.clients.redis.del(
            `rate:${EVENTS_KV_HANDLE_LIMIT.scope}:${tieredUserId}`,
        );

        await seedKvShareHandles(tiered.server, {
            ownerUserId: tieredUserId,
            ownerUuid: tieredUuid,
            granteeUserId: thirdUserId,
            count: cap,
            appUid: () => namespace,
        });

        const refused = await mintTiered('over:the:app:', namespace);
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('events_kv_handle_limit_reached');

        // The account itself is nowhere near its own cap, so a mint into
        // another namespace still succeeds.
        const accepted = await mintTiered(
            'still:room:',
            await registerApp(tiered, tieredUserId),
        );
        expect(accepted.status).toBe(200);
    });

    it('lets a free global namespace exceed the per-app cap', async () => {
        await setEmail(`${tiered.users.user.username}@example.invalid`);
        await tiered.server.clients.db.write(
            'DELETE FROM `kv_share_handles` WHERE `owner_user_id` = ?',
            [tieredUserId],
        );
        const cap =
            EVENTS_KV_HANDLES_PER_APP.bySubscription[DEFAULT_FREE_SUBSCRIPTION];
        try {
            await seedKvShareHandles(tiered.server, {
                ownerUserId: tieredUserId,
                ownerUuid: tieredUuid,
                granteeUserId: thirdUserId,
                count: cap,
                appUid: () => KV_GLOBAL_APP_KEY,
            });
            const accepted = await mintTiered('global:still:room:');
            expect(accepted.status).toBe(200);
        } finally {
            await tiered.server.clients.db.write(
                'DELETE FROM `kv_share_handles` WHERE `owner_user_id` = ?',
                [tieredUserId],
            );
        }
    });
});
