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

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import type { BackgroundTaskStore } from './BackgroundTaskStore.js';

describe('BackgroundTaskStore', () => {
    let server: PuterServer;
    let store: BackgroundTaskStore;

    beforeAll(async () => {
        server = await setupTestServer();
        store = server.stores.backgroundTask;
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const queued = async (payload = '{"n":1}') => {
        const at = [`ns-${randomUUID()}`, 'test.kind', randomUUID()] as const;
        await store.enqueue(...at, payload);
        return at;
    };
    const claimAs = (at: readonly [string, string, string], token: string) =>
        store.claim(...at, { token, owner: 'node', leaseMs: 60_000 });
    const rowOf = async (at: readonly [string, string, string]) =>
        (
            await server.clients.db.pread(
                'SELECT * FROM `background_tasks` WHERE `namespace` = ? AND `kind` = ? AND `subject` = ?',
                [...at],
            )
        )[0];

    it('queues a task once, keeping the first payload', async () => {
        const at = await queued('{"n":1}');
        await store.enqueue(...at, '{"n":2}');

        expect(await store.listDue(at[0], [at[1]], 10)).toEqual([
            { kind: at[1], subject: at[2] },
        ]);
        expect((await rowOf(at))?.payload).toBe('{"n":1}');
    });

    it('holds a delayed task back, and moves it up when queued again sooner', async () => {
        const at = [`ns-${randomUUID()}`, 'test.kind', randomUUID()] as const;
        await store.enqueue(...at, '{"n":1}', { delayMs: 60_000 });
        expect(await store.listDue(at[0], [at[1]], 10)).toEqual([]);
        expect(await claimAs(at, 'early')).toBe(false);

        // A later time changes nothing; a sooner one does.
        await store.enqueue(...at, '{"n":2}', { delayMs: 120_000 });
        expect(await store.listDue(at[0], [at[1]], 10)).toEqual([]);
        await store.enqueue(...at, '{"n":3}');

        expect(await store.listDue(at[0], [at[1]], 10)).toHaveLength(1);
        expect((await rowOf(at))?.payload).toBe('{"n":1}');
    });

    it('leaves the wait of a failed or held task alone when it is queued again', async () => {
        const failed = await queued();
        await claimAs(failed, 'first');
        await store.release(...failed, 'first', {
            delayMs: 60_000,
            error: 'storage down',
        });
        await store.enqueue(...failed, '{}');
        expect(await store.listDue(failed[0], [failed[1]], 10)).toEqual([]);

        const held = await queued();
        await claimAs(held, 'running');
        const before = (await rowOf(held))?.next_attempt_at;
        await store.enqueue(...held, '{}');
        expect((await rowOf(held))?.next_attempt_at).toBe(before);
    });

    it('leaves the wait of a task that was put off alone, unless told to wake it', async () => {
        const isDue = async (at: readonly [string, string, string]) =>
            (await store.listDue(at[0], [at[1]], 10)).length === 1;
        for (const error of [null, 'storage down']) {
            const at = await queued();
            await claimAs(at, 'first');
            await store.release(...at, 'first', { delayMs: 0, error });
            await claimAs(at, 'second');
            await store.release(...at, 'second', {
                delayMs: 60_000,
                error: null,
                postponed: true,
            });
            await store.enqueue(...at, '{}');
            expect(await isDue(at)).toBe(false);
            await store.enqueue(...at, '{}', { wake: true });
            expect(await isDue(at)).toBe(true);
        }

        const failed = await queued();
        await claimAs(failed, 'first');
        await store.release(...failed, 'first', {
            delayMs: 60_000,
            error: 'storage down',
        });
        await store.enqueue(...failed, '{}', { wake: true });
        expect(await isDue(failed)).toBe(false);
    });

    it('lists only the kinds asked for, in their own namespace', async () => {
        const at = await queued();

        expect(await store.listDue(at[0], ['other.kind'], 10)).toEqual([]);
        expect(await store.listDue('elsewhere', [at[1]], 10)).toEqual([]);
        expect(await store.listDue(at[0], [], 10)).toEqual([]);
    });

    it('lets one claim hold a task and hides it from the due list', async () => {
        const at = await queued();

        expect(await claimAs(at, 'first')).toBe(true);
        expect(await claimAs(at, 'second')).toBe(false);
        expect(await store.listDue(at[0], [at[1]], 10)).toEqual([]);
        expect(await store.readClaimed(...at, 'first')).toEqual({
            payload: '{"n":1}',
            state: null,
            attempts: 0,
        });
        expect(await store.readClaimed(...at, 'second')).toBeNull();
    });

    it('hands a task whose lease ran out to the next claim', async () => {
        const at = await queued();
        await claimAs(at, 'dead');
        await server.clients.db.write(
            'UPDATE `background_tasks` SET `lease_until` = 1 WHERE `subject` = ?',
            [at[2]],
        );

        expect(await claimAs(at, 'next')).toBe(true);
        // The run that lost it can no longer write.
        expect(await store.renew(...at, 'dead', 60_000)).toBe(false);
        expect(await store.saveState(...at, 'dead', '{}')).toBe(false);
        expect(await store.complete(...at, 'dead')).toBe(false);
        expect(
            await store.release(...at, 'dead', { delayMs: 0, error: 'x' }),
        ).toBe(false);
        expect(await rowOf(at)).toMatchObject({
            lease_token: 'next',
            attempts: 0,
        });
    });

    it('keeps saved state for the next claim', async () => {
        const at = await queued();
        await claimAs(at, 'first');
        expect(await store.saveState(...at, 'first', '{"step":2}')).toBe(true);
        await store.release(...at, 'first', { delayMs: 0, error: null });

        await claimAs(at, 'second');
        expect((await store.readClaimed(...at, 'second'))?.state).toBe(
            '{"step":2}',
        );
    });

    it('counts a failed release and holds the task until its delay passes', async () => {
        const at = await queued();
        await claimAs(at, 'first');
        await store.release(...at, 'first', {
            delayMs: 60_000,
            error: 'storage down',
        });

        expect(await rowOf(at)).toMatchObject({
            attempts: 1,
            last_error: 'storage down',
            lease_token: null,
        });
        expect(await store.listDue(at[0], [at[1]], 10)).toEqual([]);
        expect(await claimAs(at, 'early')).toBe(false);
    });

    it('releases an interrupted run without counting an attempt', async () => {
        const at = await queued();
        await claimAs(at, 'first');
        await store.release(...at, 'first', { delayMs: 0, error: null });

        expect((await rowOf(at))?.attempts).toBe(0);
        expect(await claimAs(at, 'second')).toBe(true);
    });

    it('cancels a task nobody holds, tried before or not', async () => {
        const at = await queued();
        await claimAs(at, 'first');
        await store.cancel(...at);
        expect(await store.readClaimed(...at, 'first')).not.toBeNull();

        await store.release(...at, 'first', { delayMs: 60_000, error: 'x' });
        await store.cancel(...at);
        expect(await rowOf(at)).toBeUndefined();
    });

    it('drops the row when the work is done', async () => {
        const at = await queued();
        await claimAs(at, 'first');

        expect(await store.complete(...at, 'first')).toBe(true);
        expect(await rowOf(at)).toBeUndefined();
    });
});
