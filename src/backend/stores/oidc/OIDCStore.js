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
import { fitsCharset } from '../../util/narrowCharset.js';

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
     * The account linked to `provider`/`providerSub` on the primary, and
     * whether it still has `email` (raw or canonical) confirmed. Null when
     * nothing is linked.
     *
     * @returns {Promise<{ userId: number; holdsAddress: boolean } | null>}
     */
    async getLinkHoldingAddress(provider, providerSub, email, canonical) {
        if (typeof providerSub !== 'string' && typeof providerSub !== 'number')
            return null;
        if (!storableAddress(email, canonical)) return null;
        const { db } = this.clients;
        const [row] = await db.pread(
            'SELECT o.`user_id`, CASE WHEN u.`email_confirmed` = ' +
                db.booleanLiteral(true) +
                ' AND (LOWER(u.`email`) = ? OR u.`clean_email` = ?) THEN 1 ELSE 0 END AS `holds` ' +
                'FROM `user_oidc_providers` o LEFT JOIN `user` u ON u.`id` = o.`user_id` ' +
                'WHERE o.`provider` = ? AND o.`provider_sub` = ? ORDER BY o.`id` ASC LIMIT 1',
            [
                String(email ?? '').toLowerCase(),
                canonical ?? '',
                provider,
                String(providerSub),
            ],
        );
        if (!row) return null;
        return {
            userId: Number(row.user_id),
            holdsAddress: Number(row.holds) === 1,
        };
    }

    /**
     * `link`, only while the account has `email` (raw or canonical) confirmed,
     * in the insert itself: an address changed in between links nothing.
     * Returns whether the link exists now; throws 409 when the identity is
     * another account's.
     */
    async linkWhileAddress(userId, provider, providerSub, email, canonical) {
        if (!storableAddress(email, canonical)) return false;
        const { db } = this.clients;
        // A link that goes between the failed insert and the read is tried
        // once more, guarded as before; nothing here inserts unguarded.
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const inserted = await db.write(
                    'INSERT INTO `user_oidc_providers` (`user_id`, `provider`, `provider_sub`, `refresh_token`) ' +
                        'SELECT ?, ?, ?, NULL FROM `user` u WHERE u.`id` = ? AND u.`email_confirmed` = ' +
                        db.booleanLiteral(true) +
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
                return inserted.anyRowsAffected;
            } catch (e) {
                if (!isUniqueViolation(e)) throw e;
            }
            const existing = await this.getLinkHoldingAddress(
                provider,
                providerSub,
                email,
                canonical,
            );
            if (!existing) continue;
            if (existing.userId !== Number(userId)) {
                throw new HttpError(
                    409,
                    `This ${provider} identity is already linked to another account`,
                    { legacyCode: 'conflict' },
                );
            }
            return existing.holdsAddress;
        }
        return false;
    }

    async unlinkAllByUserId(userId) {
        await this.clients.db.write(
            'DELETE FROM `user_oidc_providers` WHERE `user_id` = ?',
            [userId],
        );
    }
}

/**
 * Whether an account could hold this address: `user.email` is latin1, and MySQL
 * fails a comparison with a value outside it rather than match nothing.
 */
const storableAddress = (email, canonical) =>
    fitsCharset(String(email ?? ''), 'latin1') &&
    fitsCharset(String(canonical ?? ''), 'latin1');
