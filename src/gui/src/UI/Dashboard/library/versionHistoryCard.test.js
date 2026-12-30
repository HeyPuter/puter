// @vitest-environment jsdom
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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jQuery from '../../../lib/jquery-3.6.1/jquery-3.6.1.min.js';

vi.mock('../UIDashboardDialog.js', async original => ({ ...await original(), default: vi.fn(async () => true) }));

globalThis.$ = jQuery;
globalThis.i18n = (key, vars) => (vars && ! Array.isArray(vars) ? `${key}(${Object.values(vars).join('|')})` : key);

const { default: UIDashboardDialog } = await import('../UIDashboardDialog.js');
const { createVersionHistoryCard } = await import('./versionHistoryCard.js');

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('version history setting', () => {
    let card, server, sent;
    const toggle = () => card.querySelector('.version-history-toggle');
    const number = () => card.querySelector('.version-history-keep');
    const note = () => card.querySelector('.version-history-note');
    const choices = () => [...number().options].map(option => option.value);
    const shown = () => ({ on: toggle().checked, keep: number().hidden ? null : number().value });
    const pick = async (value) => {
        number().value = value;
        number().dispatchEvent(new Event('change'));
        await settle();
    };
    const flip = async () => {
        toggle().click();
        await settle();
    };
    const open = async (settings) => {
        server = settings;
        const created = createVersionHistoryCard(card);
        await created.load();
        return created;
    };

    beforeEach(() => {
        sent = [];
        window.gui_params = { file_library: { versions: true } };
        window.api_origin = 'https://api.test';
        window.auth_token = 'token';
        vi.stubGlobal('fetch', vi.fn(async (_url, { method, body } = {}) => {
            if ( method === 'POST' ) {
                const { keep } = JSON.parse(body);
                sent.push(keep);
                server = { keep, maxKeep: server.maxKeep };
            }
            return { ok: true, json: async () => server };
        }));
        card = document.createElement('div');
        card.hidden = true;
        document.body.append(card);
    });
    afterEach(() => {
        document.body.innerHTML = '';
        delete window.gui_params;
        vi.unstubAllGlobals();
        UIDashboardDialog.mockReset().mockResolvedValue(true);
    });

    it('offers what the plan allows', async () => {
        await open({ keep: 0, maxKeep: 2 });
        expect(card.hidden).toBe(false);
        expect(shown()).toEqual({ on: false, keep: null });
        expect(note().textContent).toBe('version_history_plan_max(2)');
        await flip();
        expect(shown()).toEqual({ on: true, keep: '2' });
        expect(choices()).toEqual(['1', '2']);
        expect(sent).toEqual([2]);
    });

    it('offers every number, and all, where the plan has no maximum', async () => {
        await open({ keep: 7, maxKeep: null });
        expect(choices()).toEqual(['1', '2', '5', '7', '10', '25', '50', '100', 'all']);
        expect(note().hidden).toBe(true);
        await pick('all');
        expect(sent).toEqual([null]);
        expect(shown()).toEqual({ on: true, keep: 'all' });
        expect(UIDashboardDialog).not.toHaveBeenCalled();
    });

    it('asks before it keeps fewer', async () => {
        await open({ keep: 10, maxKeep: null });
        UIDashboardDialog.mockResolvedValueOnce(false);
        await pick('5');
        expect(sent).toEqual([]);
        expect(shown()).toEqual({ on: true, keep: '10' });

        await pick('5');
        expect(UIDashboardDialog).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'version_history_fewer_confirm(5)', tone: 'danger' }));
        await flip();
        expect(UIDashboardDialog).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'version_history_off_confirm' }));
        expect(sent).toEqual([5, 0]);
        expect(shown()).toEqual({ on: false, keep: null });
    });

    it('says until when more are kept than the plan does, and asks before that ends', async () => {
        await open({ keep: 0, maxKeep: 2, keptUntil: 1767225600 });
        expect(note().textContent).toMatch(/version_history_kept_until\(.+\)/);
        UIDashboardDialog.mockResolvedValueOnce(false);
        await flip();
        expect(UIDashboardDialog).toHaveBeenCalledOnce();
        expect(sent).toEqual([]);
    });

    it('shows what the server has when it can’t be saved', async () => {
        await open({ keep: 2, maxKeep: null });
        const answers = fetch.getMockImplementation();
        fetch.mockImplementation(async (url, init) => ({
            ...await answers(url, init),
            // Saved, but the answer went missing.
            ...(init?.method === 'POST' ? { ok: false, status: 500 } : {}),
        }));
        await pick('25');
        expect(UIDashboardDialog).toHaveBeenCalledWith(expect.objectContaining({ message: 'version_history_save_failed' }));
        expect(shown()).toEqual({ on: true, keep: '25' });

        fetch.mockRejectedValue(new Error('offline'));
        await pick('50');
        expect(shown()).toEqual({ on: true, keep: '25' });
    });

    it('asks when it was set to more in another tab', async () => {
        await open({ keep: 2, maxKeep: null });
        server = { keep: null, maxKeep: null };
        UIDashboardDialog.mockResolvedValueOnce(false);
        await pick('10');
        expect(UIDashboardDialog).toHaveBeenCalledWith(expect.objectContaining({ message: 'version_history_fewer_confirm(10)' }));
        expect(sent).toEqual([]);
        expect(shown()).toEqual({ on: true, keep: 'all' });
    });

    it('stays away while versions are off, or not known', async () => {
        window.gui_params.file_library.versions = false;
        await open({ keep: 2, maxKeep: null });
        expect(fetch).not.toHaveBeenCalled();
        window.gui_params.file_library.versions = true;
        fetch.mockRejectedValueOnce(new Error('offline'));
        const { load } = createVersionHistoryCard(card);
        await load();
        expect(card.hidden).toBe(true);
    });
});
