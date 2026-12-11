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
import { resetAuthGlobals } from './authTestSetup.js';
import { mountTurnstile, turnstileHtml } from './authTurnstile.js';

const form = () => $(`<form>${turnstileHtml('key')}</form>`).appendTo(document.body);
const mount = () => mountTurnstile(form(), 'key', () => false);
const options = () => window.turnstile.render.mock.calls[0][1];
const fakeTurnstile = () => {
    window.turnstile = { render: vi.fn(() => 'widget'), reset: vi.fn() };
};

/** Whether `promise` has settled, without waiting for it. */
const state = async (promise) => {
    const marker = {};
    try {
        const value = await Promise.race([promise, Promise.resolve(marker)]);
        return value === marker ? 'pending' : { value };
    } catch ( reason ) {
        return { reason };
    }
};

beforeEach(() => {
    resetAuthGlobals();
});
afterEach(() => {
    vi.useRealTimers();
});

describe('mountTurnstile', () => {
    it('hands over the token the widget already produced', async () => {
        fakeTurnstile();
        const turnstile = mount();
        options().callback('tok');
        expect(await turnstile.waitForToken()).toBe('tok');
    });

    it('waits for a new token once the old one expires', async () => {
        fakeTurnstile();
        const turnstile = mount();
        options().callback('old');
        options()['expired-callback']();
        expect(await state(turnstile.waitForToken())).toBe('pending');
        options().callback('new');
        expect(await turnstile.waitForToken()).toBe('new');
    });

    it('takes a renewed token even without an expiry first', async () => {
        fakeTurnstile();
        const turnstile = mount();
        options().callback('old');
        options().callback('new');
        expect(await turnstile.waitForToken()).toBe('new');
    });

    it('waits for a fresh token after a reset', async () => {
        fakeTurnstile();
        const turnstile = mount();
        options().callback('spent');
        turnstile.reset();
        expect(window.turnstile.reset).toHaveBeenCalledWith('widget');
        expect(await state(turnstile.waitForToken())).toBe('pending');
    });

    it('rejects a waiting submit on an error, then waits on the retry', async () => {
        fakeTurnstile();
        const turnstile = mount();
        const waiting = turnstile.waitForToken();
        options()['error-callback']('300030');
        expect(await state(waiting)).toEqual({ reason: 'captcha_failed' });
        expect(await state(turnstile.waitForToken())).toBe('pending');
    });

    it('keeps rejecting after an error Turnstile does not retry, until a token comes', async () => {
        fakeTurnstile();
        const turnstile = mount();
        const waiting = turnstile.waitForToken();
        options()['error-callback']('200100');
        expect(await state(waiting)).toEqual({ reason: 'captcha_failed' });
        expect(await state(turnstile.waitForToken())).toEqual({ reason: 'captcha_failed' });
        options().callback('tok');
        expect(await turnstile.waitForToken()).toBe('tok');
    });

    it('rejects on a timed-out challenge', async () => {
        fakeTurnstile();
        const turnstile = mount();
        const waiting = turnstile.waitForToken();
        options()['timeout-callback']();
        expect(await state(waiting)).toEqual({ reason: 'captcha_timeout' });
    });

    it('keeps rejecting in a browser Turnstile does not support', async () => {
        fakeTurnstile();
        const turnstile = mount();
        options()['unsupported-callback']();
        expect(await state(turnstile.waitForToken())).toEqual({ reason: 'captcha_unsupported' });
        expect(await state(turnstile.waitForToken())).toEqual({ reason: 'captcha_unsupported' });
    });

    it('tells a waiting submit when Cloudflare wants a click', async () => {
        fakeTurnstile();
        const turnstile = mount();
        const onStatus = vi.fn();
        const waiting = turnstile.waitForToken(onStatus);
        expect(onStatus).toHaveBeenLastCalledWith('captcha_checking');
        options()['before-interactive-callback']();
        expect(onStatus).toHaveBeenLastCalledWith('captcha_interactive');
        options()['after-interactive-callback']();
        expect(onStatus).toHaveBeenLastCalledWith('captcha_checking');
        options().callback('tok');
        await waiting;
        options()['before-interactive-callback']();
        expect(onStatus).toHaveBeenCalledTimes(3);
    });

    it('asks for the click straight away when the challenge is already showing', () => {
        fakeTurnstile();
        const turnstile = mount();
        options()['before-interactive-callback']();
        const onStatus = vi.fn();
        void turnstile.waitForToken(onStatus);
        expect(onStatus).toHaveBeenCalledWith('captcha_interactive');
    });

    it('gives up when the script never loads', async () => {
        vi.useFakeTimers();
        const turnstile = mount();
        const waiting = turnstile.waitForToken();
        waiting.catch(() => {});
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await state(waiting)).toEqual({ reason: 'captcha_unavailable' });
    });

    it('keeps waiting when the script loads before the deadline', async () => {
        vi.useFakeTimers();
        const turnstile = mount();
        const waiting = turnstile.waitForToken();
        fakeTurnstile();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await state(waiting)).toBe('pending');
        options().callback('tok');
        await expect(waiting).resolves.toBe('tok');
    });
});
