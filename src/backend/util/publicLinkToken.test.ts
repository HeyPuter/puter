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
import { describe, expect, it } from 'vitest';
import {
    newLinkNonce,
    parsePublicLinkToken,
    publicLinkMacValid,
    publicLinkToken,
    publicLinkUrl,
    redactLinkTokens,
} from './publicLinkToken.js';

const config = {
    url_signature_secret: 'a-secret',
    origin: 'https://puter.test',
};
const uid = randomUUID();
const nonce = newLinkNonce();
const token = publicLinkToken(config, uid, nonce);

describe('public link tokens', () => {
    it('opens with its own uid, nonce and secret only', () => {
        const parsed = parsePublicLinkToken(token)!;
        expect(parsed.shareUid).toBe(uid);
        expect(publicLinkMacValid(config, parsed, nonce)).toBe(true);

        expect(publicLinkMacValid(config, parsed, newLinkNonce())).toBe(false);
        expect(
            publicLinkMacValid(
                config,
                { ...parsed, shareUid: randomUUID() },
                nonce,
            ),
        ).toBe(false);
        expect(
            publicLinkMacValid(
                { url_signature_secret: 'another' },
                parsed,
                nonce,
            ),
        ).toBe(false);
    });

    it('is the same each time, so the owner can be shown it again', () => {
        expect(publicLinkToken(config, uid, nonce)).toBe(token);
        expect(publicLinkUrl(config, uid, nonce)).toBe(
            `https://puter.test/s/${token}`,
        );
    });

    it('is not made without a secret', () => {
        expect(() =>
            publicLinkToken({ url_signature_secret: '' }, uid, nonce),
        ).toThrow();
    });

    it.each([
        undefined,
        null,
        42,
        '',
        uid,
        `${uid}.`,
        `${token}x`,
        ` ${token}`,
        `${token}\n`,
        token.toUpperCase(),
        token.replace('.', '/'),
        [token],
    ])('does not read %j as one', (value) => {
        expect(parsePublicLinkToken(value)).toBeNull();
    });

    it('keeps a nonce within its column', () => {
        expect(nonce.length).toBeLessThanOrEqual(64);
        expect(newLinkNonce()).not.toBe(nonce);
    });

    it('is taken out of text, leaving the share it names', () => {
        const mac = token.slice(uid.length + 1);
        for (const text of [
            `/share/public/${token}/file/${uid}?download=1`,
            `https://puter.test/s/${token}`,
            `/x?next=%2Fs%2F${uid}%2E${mac}`,
        ]) {
            const redacted = redactLinkTokens(text);
            expect(redacted).not.toContain(mac);
            expect(redacted).toContain(uid);
        }
        expect(redactLinkTokens(`/file/${uid}?download=1`)).toBe(
            `/file/${uid}?download=1`,
        );
    });
});
