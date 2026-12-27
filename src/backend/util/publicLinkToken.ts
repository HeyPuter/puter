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

import { createHmac, randomBytes } from 'node:crypto';
import type { IConfig } from '../types.js';
import { secretsEqual } from './secureCompare.js';

/**
 * The token of a link that opens an item without an account: `<share
 * uid>.<mac>`, the mac being an HMAC over the uid and the share row's nonce.
 * Nothing secret is stored, so the owner can be shown the link again, and a new
 * nonce ends the old link.
 */

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const LINK_TOKEN = new RegExp(`^(${UUID})\\.([A-Za-z0-9_-]{43})$`);
/** A token inside a longer string, percent-encoded or not. */
const EMBEDDED_TOKEN = new RegExp(`(${UUID})(?:\\.|%2e)[\\w%-]{43,}`, 'gi');

type LinkConfig = Pick<IConfig, 'url_signature_secret' | 'origin'>;

export const newLinkNonce = (): string => randomBytes(32).toString('base64url');

const linkMac = (
    config: Pick<LinkConfig, 'url_signature_secret'>,
    shareUid: string,
    nonce: string,
): string => {
    const secret = config.url_signature_secret;
    // An empty key would make every token computable.
    if (!secret) throw new Error('public links need `url_signature_secret`');
    // Purpose-labelled key, so nothing else signed with the platform secret
    // can be replayed as a link.
    const key = createHmac('sha256', secret)
        .update('puter-fs:public-link')
        .digest();
    return createHmac('sha256', key)
        .update(`${shareUid}/${nonce}`)
        .digest('base64url');
};

export const publicLinkToken = (
    config: Pick<LinkConfig, 'url_signature_secret'>,
    shareUid: string,
    nonce: string,
): string => `${shareUid}.${linkMac(config, shareUid, nonce)}`;

/** The address the owner hands out. */
export const publicLinkUrl = (
    config: LinkConfig,
    shareUid: string,
    nonce: string,
): string => `${config.origin}/s/${publicLinkToken(config, shareUid, nonce)}`;

/** The parts of a well-formed token, unverified; null for anything else. */
export const parsePublicLinkToken = (
    token: unknown,
): { shareUid: string; mac: string } | null => {
    const match = typeof token === 'string' ? LINK_TOKEN.exec(token) : null;
    return match ? { shareUid: match[1]!, mac: match[2]! } : null;
};

export const publicLinkMacValid = (
    config: Pick<LinkConfig, 'url_signature_secret'>,
    { shareUid, mac }: { shareUid: string; mac: string },
    nonce: string,
): boolean => secretsEqual(mac, linkMac(config, shareUid, nonce));

/** `text` with the secret half of any link token taken out, for logs. */
export const redactLinkTokens = (text: string): string =>
    text.replace(EMBEDDED_TOKEN, '$1.[redacted]');
