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

import { HttpError } from '../../core/http/HttpError.js';
import type { IConfig } from '../../types.js';
import { assertFileLibraryEnabled } from '../../util/fileLibrary.js';
import { publicLinkUrl } from '../../util/publicLinkToken.js';

/**
 * The rules of a link that opens an item without an account, as asked for in a
 * share call and as read back from its row.
 */

/** The furthest off a link may be set to expire. */
export const MAX_LINK_LIFETIME_MS = 366 * 24 * 60 * 60 * 1000;

/** What a share call says about the link, unchecked. */
export interface LinkInput {
    recipient?: { anyone?: unknown; requireAccount?: unknown };
    mode?: unknown;
    expiresAt?: unknown;
    rotate?: unknown;
}

export interface NoAccountRequest {
    /** Epoch ms; null for never, undefined to leave what is there. */
    expiresAt: number | null | undefined;
    /** Replace the link's address, ending the one handed out before. */
    rotate: boolean;
}

/** The columns that make a link row one that needs no account. */
export interface LinkRow {
    uid: string;
    link_nonce?: string | null;
    expires_at?: number | null;
}

export const badRequest = (message: string) =>
    new HttpError(400, message, { legacyCode: 'bad_request' });

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T.+)?$/;

/** `value` as epoch ms, if it lies between now and `lifetimeMs` from now. */
export const parseExpiry = (
    value: unknown,
    now: number,
    lifetimeMs: number,
    within: string,
): number => {
    const at =
        typeof value === 'number'
            ? value
            : typeof value === 'string' && ISO_DATE.test(value)
              ? Date.parse(value)
              : NaN;
    if (!Number.isSafeInteger(at)) {
        throw badRequest(
            '`expiresAt` must be an ISO 8601 date or epoch milliseconds',
        );
    }
    if (at <= now) throw badRequest('`expiresAt` must be in the future');
    if (at > now + lifetimeMs) {
        throw badRequest(`\`expiresAt\` must be within ${within}`);
    }
    return at;
};

/** Which kind of link a recipient names; undefined when it doesn't say. */
export const requiresAccount = (
    recipient: LinkInput['recipient'],
): boolean | undefined => {
    const value = recipient?.requireAccount;
    if (value === undefined) return undefined;
    if (typeof value !== 'boolean') {
        throw badRequest('`requireAccount` must be true or false');
    }
    if (recipient?.anyone !== true) {
        throw badRequest('`requireAccount` only applies with `anyone: true`');
    }
    return value;
};

/** Refuses what only a link that needs no account takes. */
export const assertNoLinkOptions = ({
    expiresAt,
    rotate,
}: Pick<LinkInput, 'expiresAt' | 'rotate'>): void => {
    if ((expiresAt ?? null) === null && (rotate ?? false) === false) return;
    throw badRequest(
        '`expiresAt` and `rotate` only apply to a link with `requireAccount: false`',
    );
};

export const assertRotate = (rotate: unknown): void => {
    if (rotate === undefined || typeof rotate === 'boolean') return;
    throw badRequest('`rotate` must be true or false');
};

/**
 * The link that needs no account this call asks for, or null for any other.
 * Only an owner makes one, so `issuerId` has to have them on.
 */
export const parseNoAccountRequest = (
    config: IConfig,
    issuerId: number,
    input: LinkInput,
    now = Date.now(),
): NoAccountRequest | null => {
    const { expiresAt, rotate } = input;
    if (requiresAccount(input.recipient) !== false) {
        assertNoLinkOptions(input);
        return null;
    }
    assertFileLibraryEnabled(config, 'publicLinks', issuerId);
    if (input.mode !== 'read') {
        throw new HttpError(
            400,
            'A link that needs no account can only give read access',
            { legacyCode: 'invalid_mode' },
        );
    }
    assertRotate(rotate);
    return {
        expiresAt:
            expiresAt === undefined || expiresAt === null
                ? (expiresAt as null | undefined)
                : parseExpiry(expiresAt, now, MAX_LINK_LIFETIME_MS, 'a year'),
        rotate: rotate === true,
    };
};

export const isNoAccountLink = (
    row: Pick<LinkRow, 'link_nonce'> | null | undefined,
): boolean => typeof row?.link_nonce === 'string';

export const linkExpired = (
    row: Pick<LinkRow, 'expires_at'>,
    now = Date.now(),
): boolean => row.expires_at != null && row.expires_at <= now;

/**
 * What a listing says about a link beyond `anyone`; nothing for one that asks
 * for an account. The address is the access, so it goes to the owner alone.
 */
export const noAccountFields = (
    config: IConfig,
    row: LinkRow,
    withUrl: boolean,
): { requireAccount?: false; expiresAt?: string | null; url?: string } => {
    if (!isNoAccountLink(row)) return {};
    return {
        requireAccount: false,
        expiresAt:
            row.expires_at == null
                ? null
                : new Date(row.expires_at).toISOString(),
        ...(withUrl
            ? { url: publicLinkUrl(config, String(row.uid), row.link_nonce!) }
            : {}),
    };
};
