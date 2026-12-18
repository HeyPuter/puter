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

import { PuterStore } from '../types';
import { HttpError } from '../../core/http/HttpError.js';
import { isUniqueViolation } from '../../util/dbError.js';

/**
 * CRUD over the `user_oidc_providers` table.
 *
 * Columns: id, user_id, provider, provider_sub, refresh_token, created_at.
 * UNIQUE(provider, provider_sub).
 */
export class OIDCStore extends PuterStore {
    // -- Reads --------------------------------------------------------

    /** Pass `primary` when the row may be newer than the replica. */
    async getByProviderSub(provider, providerSub, { primary = false } = {}) {
        // Some providers send a numeric `sub`, and links were stored from it.
        if (typeof providerSub !== 'string' && typeof providerSub !== 'number')
            return null;
        // Ordered so a sub that predates the UNIQUE index (two callbacks for the
        // same new identity used to be able to both insert) always resolves to
        // the same link, instead of bouncing the user between two accounts.
        const sql =
            'SELECT * FROM `user_oidc_providers` WHERE `provider` = ? AND `provider_sub` = ? ORDER BY `id` ASC LIMIT 1';
        // As a string: MySQL compares a varchar with a number numerically, so
        // `123` would also match '0123'.
        const params = [provider, String(providerSub)];
        const rows = primary
            ? await this.clients.db.pread(sql, params)
            : await this.clients.db.read(sql, params);
        return rows[0] ?? null;
    }

    /** Pass `primary` when a link may have just been made or removed. */
    async listByUserId(userId, { primary = false } = {}) {
        const sql = 'SELECT * FROM `user_oidc_providers` WHERE `user_id` = ?';
        return primary
            ? this.clients.db.pread(sql, [userId])
            : this.clients.db.read(sql, [userId]);
    }

    // -- Writes -------------------------------------------------------

    async link(userId, provider, providerSub, refreshToken = null) {
        try {
            await this.clients.db.write(
                'INSERT INTO `user_oidc_providers` (`user_id`, `provider`, `provider_sub`, `refresh_token`) VALUES (?, ?, ?, ?)',
                [userId, provider, String(providerSub), refreshToken],
            );
            return;
        } catch (e) {
            if (!isUniqueViolation(e)) throw e;
        }

        // UNIQUE(provider, provider_sub) collision — either we're re-linking
        // the same (user, provider, sub) triple (idempotent no-op), or the
        // sub already belongs to a DIFFERENT user. The latter must fail loudly
        // so callers don't assume success and act on an unrelated account.
        // The primary: it rejected the insert, so it has the row.
        const existing = await this.getByProviderSub(provider, providerSub, {
            primary: true,
        });
        if (!existing) return;
        if (existing.user_id !== userId) {
            // The caller is told there is a conflict, not whose.
            console.warn('[oidc] link conflict', {
                provider,
                providerSub,
                boundTo: existing.user_id,
                userId,
            });
            throw new HttpError(
                409,
                `This ${provider} identity is already linked to another account`,
                { legacyCode: 'conflict' },
            );
        }
    }

    /**
     * `link`, only while the account has `email` (raw or canonical) confirmed,
     * in the insert itself: an address changed in between links nothing.
     * Returns whether the link exists now.
     */
    async linkWhileAddress(userId, provider, providerSub, email, canonical) {
        let inserted;
        try {
            inserted = await this.clients.db.write(
                'INSERT INTO `user_oidc_providers` (`user_id`, `provider`, `provider_sub`, `refresh_token`) ' +
                    'SELECT ?, ?, ?, NULL FROM `user` u WHERE u.`id` = ? AND u.`email_confirmed` = ' +
                    this.clients.db.booleanLiteral(true) +
                    ' AND (LOWER(u.`email`) = ? OR u.`clean_email` = ?)',
                [
                    userId,
                    provider,
                    String(providerSub),
                    userId,
                    String(email).toLowerCase(),
                    canonical,
                ],
            );
        } catch (e) {
            if (!isUniqueViolation(e)) throw e;
            // As `link`: idempotent for this account, a conflict for another.
            await this.link(userId, provider, providerSub, null);
            return true;
        }
        return inserted.anyRowsAffected;
    }

    async unlinkAllByUserId(userId) {
        await this.clients.db.write(
            'DELETE FROM `user_oidc_providers` WHERE `user_id` = ?',
            [userId],
        );
    }
}
