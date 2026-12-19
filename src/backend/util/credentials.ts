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

import bcrypt from 'bcrypt';
import { createHash, randomInt } from 'node:crypto';

const PASSWORD_HASH_ROUNDS = 8;

/** The bcrypt hash stored in `user.password`. */
export const hashPassword = (plain: string): Promise<string> =>
    bcrypt.hash(plain, PASSWORD_HASH_ROUNDS);

/**
 * Names the password hash a sign-in verified, so a later step can tell it was
 * replaced or removed meanwhile without carrying the hash itself.
 */
export const credentialFingerprint = (hash: string | null): string =>
    createHash('sha256')
        .update(hash ?? '')
        .digest('base64url');

/** The six-digit code a confirmation email carries. */
export const generateEmailConfirmCode = (): string =>
    String(randomInt(100000, 1000000));
