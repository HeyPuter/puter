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

import { createHmac } from 'node:crypto';
import { secretsEqual } from './secureCompare.js';

/** Bytes of HMAC an unsubscribe token carries. */
const TOKEN_BYTES = 16;

/**
 * An HMAC over the account's uuid, so the link works without signing in and
 * can't be built from the uuid alone. Signed with `jwt_secret_v2`.
 */
const unsubscribeToken = (userUuid: string, secret: string): string => {
    // An empty key would make every token computable.
    if (!secret) throw new Error('unsubscribe links need a signing secret');
    return createHmac('sha256', secret)
        .update(`unsubscribe-link:${userUuid}`)
        .digest()
        .subarray(0, TOKEN_BYTES)
        .toString('base64url');
};

/** The link an email carries to unsubscribe the account it was sent to. */
export const unsubscribeUrl = (
    origin: string,
    userUuid: string,
    secret: string,
): string =>
    `${origin.replace(/\/+$/, '')}/unsubscribe?user_uuid=${encodeURIComponent(userUuid)}&token=${unsubscribeToken(userUuid, secret)}`;

export const unsubscribeTokenValid = (
    userUuid: string,
    token: string,
    secret: string,
): boolean =>
    Boolean(secret) && secretsEqual(token, unsubscribeToken(userUuid, secret));
