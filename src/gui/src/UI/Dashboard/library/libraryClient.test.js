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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { changeInTurn, countMatches, keepsVersions, libraryEnabled, setDetailsOnMany, setVersionsKept } from './libraryClient.js';

beforeEach(() => {
    vi.stubGlobal('window', { gui_params: {} });
    vi.stubGlobal('puter', { fs: { search: vi.fn(), setMetadata: vi.fn() } });
});

describe('the switches', () => {
    it('are off until the server says otherwise', () => {
        expect(libraryEnabled('metadata')).toBe(false);
        window.gui_params = { file_library: { metadata: false, versions: true } };
        expect([libraryEnabled('metadata'), libraryEnabled('versions'), libraryEnabled('publicLinks')]).toEqual([false, true, false]);
    });
});

describe('counting', () => {
    it('goes out two at a time, without the ones nobody waits for any more', async () => {
        const answers = [];
        puter.fs.searchCounts = vi.fn(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
        const settle = () => new Promise(resolve => setTimeout(resolve, 0));
        let wanted = true;
        const first = countMatches({ query: 'a' });
        const second = countMatches({ query: 'b' });
        const dropped = countMatches({ query: 'c' }, { isWanted: () => wanted });
        const last = countMatches({ query: 'd' });
        const asked = () => puter.fs.searchCounts.mock.calls.map(([{ query }]) => query);
        await settle();
        expect(asked()).toEqual(['a', 'b']);
        wanted = false;
        answers[0].reject({ message: 'timeout' });
        await expect(first).rejects.toEqual({ message: 'timeout' });
        expect(await dropped).toBeNull();
        await settle();
        expect(asked()).toEqual(['a', 'b', 'd']);
        answers[1].resolve({ fields: [] });
        answers[2].resolve({ total: 4, fields: [] });
        expect(await second).toEqual({ fields: [] });
        expect(await last).toEqual({ total: 4, fields: [] });
        countMatches({ query: 'e' });
        countMatches({ query: 'f' });
        countMatches({ query: 'g' });
        await settle();
        expect(asked().slice(3)).toEqual(['e', 'f']);
    });
});

describe('changing many files', () => {
    const files = count => Array.from({ length: count }, (_, i) => ({ uid: `u${i}`, path: `/a/${i}` }));

    it('goes out 500 at a time, and tells what was refused from what got no answer', async () => {
        puter.fs.setMetadata
            .mockImplementationOnce(async ({ uids }) => uids.map((uid, i) => (i === 0
                ? { uid, error: { code: 'forbidden', message: 'No access' } }
                : { path: '/elsewhere', uid, values: {} })))
            .mockRejectedValueOnce({ code: 'request_timeout', message: 'timeout' })
            .mockRejectedValueOnce({ code: 'too_many_requests', message: 'Slow down' });
        const progress = [];
        const result = await setDetailsOnMany(files(1003), { title: 'x' }, { onProgress: done => progress.push(done) });
        expect(puter.fs.setMetadata.mock.calls.map(([{ uids }]) => uids.length)).toEqual([500, 500, 3]);
        expect(result.done).toBe(499);
        expect(result.failed).toEqual([
            { uid: 'u0', error: { code: 'forbidden', message: 'No access' } },
            ...['u1000', 'u1001', 'u1002'].map(uid => ({ uid, error: { code: 'too_many_requests', message: 'Slow down' } })),
        ]);
        expect(result.unknown).toEqual(files(1000).slice(500).map(({ uid }) => uid));
        // By uid: another file may be at the path by now.
        expect(puter.fs.setMetadata.mock.calls[2][0]).toEqual({ uids: ['u1000', 'u1001', 'u1002'], changes: { title: 'x' } });
        expect(progress).toEqual([500, 1000, 1003]);
    });

    it('goes out in smaller parts when it’s too much for one request', async () => {
        const tooLarge = { code: 'metadata_too_large', message: 'Too much' };
        puter.fs.setMetadata.mockImplementation(async ({ uids }) => {
            if ( uids.length > 200 || uids.includes('u7') ) throw tooLarge;
            return uids.map(uid => ({ uid, values: {} }));
        });
        const progress = [];
        const result = await setDetailsOnMany(files(500), { title: 'x' }, { onProgress: done => progress.push(done) });
        expect(result).toEqual({ done: 499, failed: [{ uid: 'u7', error: tooLarge }], unknown: [] });
        expect(progress).toEqual([...progress].sort((a, b) => a - b));
        expect(progress.at(-1)).toBe(500);
    });

    it('leaves out of a later part what may have been changed since', async () => {
        vi.useFakeTimers();
        try {
            let answerFirst;
            puter.fs.setMetadata
                .mockRejectedValueOnce({ code: 'metadata_too_large' })
                .mockImplementationOnce(() => new Promise(resolve => {
                    answerFirst = () => resolve([{ uid: 'a' }, { uid: 'b' }]);
                }))
                .mockImplementation(async ({ uids }) => uids.map(uid => ({ uid })));
            const many = setDetailsOnMany(['a', 'b', 'c', 'd'].map(uid => ({ uid })), { title: 'old' });
            const later = vi.fn().mockResolvedValue('stored');
            changeInTurn(['d'], later);
            await vi.advanceTimersByTimeAsync(10_100);
            expect(later).toHaveBeenCalled();
            answerFirst();
            expect(await many).toEqual({ done: 3, failed: [], unknown: ['d'] });
            expect(puter.fs.setMetadata.mock.calls.at(-1)[0].uids).toEqual(['c']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('waits for earlier changes to any of the files, and later ones wait for it', async () => {
        const answers = {};
        const send = name => () => new Promise((resolve, reject) => {
            answers[name] = { resolve, reject };
        });
        const settle = () => new Promise(resolve => setTimeout(resolve, 0));
        puter.fs.setMetadata.mockImplementation(send('many'));
        const first = changeInTurn(['a'], send('first'));
        const many = setDetailsOnMany([{ uid: 'a' }, { uid: 'b' }], { title: 'B' });
        const later = changeInTurn(['b'], send('later'));
        changeInTurn(['c'], send('other'));
        await settle();
        expect(Object.keys(answers)).toEqual(['first', 'other']);
        answers.first.reject(new Error('Failed to fetch'));
        await expect(first).rejects.toThrow('Failed to fetch');
        await settle();
        expect(Object.keys(answers)).toEqual(['first', 'other', 'many']);
        answers.many.resolve([{ uid: 'a' }, { uid: 'b' }]);
        expect((await many).done).toBe(2);
        await settle();
        answers.later.resolve('stored');
        expect(await later).toBe('stored');
    });

    it('doesn’t wait long for one that hangs', async () => {
        vi.useFakeTimers();
        try {
            changeInTurn(['hangs'], () => new Promise(() => {}));
            puter.fs.setMetadata.mockResolvedValue([{ uid: 'hangs' }]);
            const many = setDetailsOnMany([{ uid: 'hangs' }], { title: 'B' });
            await vi.advanceTimersByTimeAsync(9_900);
            expect(puter.fs.setMetadata).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(200);
            expect((await many).done).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('whether a file’s versions are kept', () => {
    it('is asked once per file, and again after a failure', async () => {
        puter.fs.listVersions = vi.fn()
            .mockResolvedValueOnce({ items: [] })
            .mockRejectedValueOnce({ message: 'offline' })
            .mockRejectedValueOnce({ code: 'versions_unavailable' });
        expect(await keepsVersions('kept')).toBe(true);
        expect(await keepsVersions('kept')).toBe(true);
        await expect(keepsVersions('lost')).rejects.toEqual({ message: 'offline' });
        expect(await keepsVersions('lost')).toBe(false);
        // Someone else's, who doesn't have versions.
        puter.fs.listVersions.mockRejectedValueOnce({ code: 'not_enabled' });
        expect(await keepsVersions('theirs')).toBe(false);
        expect(puter.fs.listVersions.mock.calls).toEqual([[{ uid: 'kept', limit: 1 }], [{ uid: 'lost', limit: 1 }], [{ uid: 'lost', limit: 1 }], [{ uid: 'theirs', limit: 1 }]]);
    });

    it('is asked again for one without, as its owner can turn them on', async () => {
        puter.fs.listVersions = vi.fn()
            .mockRejectedValueOnce({ code: 'versions_unavailable' })
            .mockResolvedValueOnce({ items: [] });
        expect(await keepsVersions('off')).toBe(false);
        expect(await keepsVersions('off')).toBe(true);
    });

    it('is asked again once the account keeps another number', async () => {
        puter.fs.listVersions = vi.fn(async () => ({ items: [] }));
        await keepsVersions('mine');
        const fetched = vi.spyOn(globalThis, 'fetch')
            .mockResolvedValue({ ok: true, json: async () => ({ keep: 0, maxKeep: 2 }) });
        expect(await setVersionsKept(0)).toEqual({ keep: 0, maxKeep: 2 });
        fetched.mockRestore();
        puter.fs.listVersions.mockRejectedValueOnce({ code: 'versions_unavailable' });
        expect(await keepsVersions('mine')).toBe(false);
    });

    it('is remembered for the last files asked about', async () => {
        puter.fs.listVersions = vi.fn(async () => ({ items: [] }));
        for ( let i = 0; i <= 500; i++ ) await keepsVersions(`many-${i}`);
        await keepsVersions('many-500');
        expect(puter.fs.listVersions).toHaveBeenCalledTimes(501);
        await keepsVersions('many-0');
        expect(puter.fs.listVersions).toHaveBeenCalledTimes(502);
    });
});
