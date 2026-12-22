/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify it under the
 * terms of the GNU Affero General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option) any
 * later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more
 * details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see
 * [https://www.gnu.org/licenses/](https://www.gnu.org/licenses/).
 */

import { v4 as uuidv4 } from 'uuid';
import { HttpError } from '../../core/http/HttpError.js';
import { execTogether } from '../../clients/redis/execTogether.js';
import { awaitLater, chunk } from '../../util/concurrency.js';
import {
    isMissingParentViolation,
    isUniqueViolation,
} from '../../util/dbError.js';
import { nowSeconds } from '../../util/time.js';
import { PuterStore } from '../types';

// `updateActivity` / `UserStore.touchLastActivity` skip cache invalidation on
// the common path: a cached `last_activity` a few minutes behind can't reach
// the idle window, and a Redis write per request isn't worth it. A copy cached
// before a long idle is dropped (see `ACTIVITY_CACHE_SLACK_SECONDS`).

// Prefix is versioned so a schema change (new columns added to the
// row shape) doesn't leak stale cached rows through Redis on a
// rolling deploy. Bump the suffix on the next schema change.
const CACHE_KEY_PREFIX = 'sessions:v2';
const CACHE_TTL_SECONDS = 15 * 60;
// Min interval between successive activity flushes per session/user.
// The in-memory throttle is per process; a Redis `SET NX` gate behind it
// keeps the other nodes from writing the same rows in the same window.
const TOUCH_THROTTLE_MS = 60 * 1000;
const TOUCH_GATE_TTL_SECONDS = TOUCH_THROTTLE_MS / 1000;
const TOUCH_GATE_PREFIX = 'sessions:touch';
// Hard cap to keep the throttle map from growing unbounded for
// long-lived processes. Clearing only loses throttling — at worst a
// brief burst of redundant UPDATEs.
const TOUCH_THROTTLE_MAX_ENTRIES = 10000;
// Width of `last_user_agent`; MySQL refuses the whole write over a longer one.
const USER_AGENT_MAX_LENGTH = 512;
// Roots per batched revoke statement; each is bound twice.
const REVOKE_CHUNK_SIZE = 500;
// A cached row whose `last_activity` trails a touch by more than this is
// dropped, so a session resumed after a long idle isn't judged on the old one.
const ACTIVITY_CACHE_SLACK_SECONDS = 24 * 60 * 60;

// Per-kind sliding-expiry windows. The `touch` path bumps `expires_at`
// to `now + window` for the session's kind on activity, so an active
// session never expires. `access_token` rows are *not* slid — their
// `expires_at` is hard-set at mint to the caller-specified value.
// Exported so AuthService can use the same values when seeding new rows.
export const WEB_WINDOW_SECONDS = 365 * 24 * 60 * 60; // 1y
export const APP_WINDOW_SECONDS = 365 * 24 * 60 * 60; // 1y
export const WORKER_WINDOW_SECONDS = 99 * 365 * 24 * 60 * 60; // 99y (virtually infinite);

export const ASSET_WINDOW_SECONDS = 7 * 24 * 60 * 60; // 7 days
// A `web` or `app` session of an account that can sign in again ends after
// this long without activity, whatever its `expires_at` says. The store can't
// tell which accounts those are; callers holding the user row pass `idleEnds`.
export const IDLE_WINDOW_SECONDS = 180 * 24 * 60 * 60; // 180d
// A sliding row with a NULL `expires_at` predates the column; it lapses this
// long after its last activity instead of never.
const SLIDING_WINDOWS = {
    web: WEB_WINDOW_SECONDS,
    app: APP_WINDOW_SECONDS,
    asset: ASSET_WINDOW_SECONDS,
};
// An app session created on a user's behalf for debugging: hard expiry, never
// slid, and hidden from the user's own session list.
export const DEBUG_APP_SESSION_KIND = 'debug_app';
// `created_via` of a `web` row handed to one of the deployment's own pages
// under another sign-in (its `parent_session_id`).
export const FIRST_PARTY_SESSION_VIA = 'first_party';
// `created_via` of an `asset` row minted under an access token's row, so a
// cookie on it is held to that token on every use.
export const ACCESS_TOKEN_ASSET_VIA = 'access_token';
// A godmode app's token lapses at most this long after the desktop last asked
// for it, so a closed desktop's tokens die on their own. A token past the max
// age is never renewed again; the next ask replaces it and revokes the old one.
export const GODMODE_TOKEN_WINDOW_SECONDS = 12 * 60 * 60; // 12h
export const GODMODE_TOKEN_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7d
// A renewal that would move a godmode token's expiry by less than this is
// skipped, so repeat launches don't each write the row.
const GODMODE_TOKEN_RENEW_STEP_SECONDS = 60 * 60; // 1h

const sqlTimestamp = (ms) =>
    new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** Unix seconds of a row's last activity, or of its creation without one. */
const lastActiveAt = (row) =>
    Number(row.last_activity) || Number(row.created_at) || 0;

/**
 * True when a row has lapsed: its `expires_at` passed, or a sliding kind with
 * none went its window without activity. NULL on any other kind (an access
 * token minted without `expiresIn`) never lapses. With `idleEnds`, a `web` or
 * `app` row also lapses after `IDLE_WINDOW_SECONDS` without activity.
 *
 * @param {Record<string, any> | null | undefined} row
 * @param {number} [now] - Unix seconds.
 * @param {{ idleEnds?: boolean }} [opts]
 */
export const isSessionExpired = (
    row,
    now = nowSeconds(),
    { idleEnds = false } = {},
) => {
    if (!row) return false;
    if (row.expires_at != null) {
        if (Number(row.expires_at) <= now) return true;
    } else if (
        Object.hasOwn(SLIDING_WINDOWS, row.kind) &&
        lastActiveAt(row) + SLIDING_WINDOWS[row.kind] <= now
    ) {
        return true;
    }
    return (
        idleEnds &&
        (row.kind === 'web' || row.kind === 'app') &&
        lastActiveAt(row) + IDLE_WINDOW_SECONDS <= now
    );
};

/**
 * True when a row was created before `notBefore` (unix seconds): an app or
 * worker row minted for an earlier app that held the same uid.
 */
const predates = (row, notBefore) =>
    notBefore != null &&
    Number(row?.created_at) > 0 &&
    Number(row.created_at) < notBefore;

export class SessionStore extends PuterStore {
    /** Worker lookups under way, so a burst of first calls inserts once. */
    #workerLookups = new Map();
    #lastSessionTouchMs = new Map();
    #lastUserTouchMs = new Map();

    /**
     * Look up an active session by its uuid. Returns `null` if not found,
     * soft-revoked, or lapsed (`isSessionExpired`). The cached row is gated the
     * same way, so a stale-but-expired row in cache doesn't grant access. The
     * idle window needs the user row and is the caller's to apply.
     */
    async getByUuid(uuid) {
        const row = await this.getByUuidAny(uuid);
        if (!row) return null;
        if (row.revoked_at != null) return null;
        if (isSessionExpired(row)) return null;
        return row;
    }

    /**
     * Like `getByUuid` but returns revoked and lapsed rows too. `primary` skips
     * the cache and replica, for a check that must see a row created moments
     * ago.
     *
     * @param {string} uuid
     * @param {{ primary?: boolean }} [options]
     */
    async getByUuidAny(uuid, { primary = false } = {}) {
        if (!uuid || typeof uuid !== 'string') return null;

        if (primary) {
            const rows = await this.clients.db.pread(
                'SELECT * FROM `sessions` WHERE `uuid` = ? LIMIT 1',
                [uuid],
            );
            return this.#normalizeRow(rows[0]);
        }

        const key = this.#cacheKey(uuid);
        const { raw, tombstoned } = await this.readCacheAndTombstones([key]);
        const cached = this.#parseCached(raw[0]);
        if (cached) return cached;

        // Revoked moments ago: a replica may still show the row live.
        const revokedRecently = tombstoned.size > 0;
        const sql = 'SELECT * FROM `sessions` WHERE `uuid` = ? LIMIT 1';
        // A session made moments ago in another region may not be on this
        // region's replica yet.
        const rows = await (revokedRecently
            ? this.clients.db.pread(sql, [uuid])
            : this.clients.db.tryHardRead(sql, [uuid], { race: false }));
        const normalized = this.#normalizeRow(rows[0]);
        if (!normalized) return null;

        if (revokedRecently) {
            void this.#writeCache(normalized);
        } else {
            void this.writeCacheUnlessDeleted([key], () =>
                this.#writeCache(normalized),
            );
        }
        return normalized;
    }

    /**
     * Get sessions for a user. By default returns only active rows; pass `{
     * includeRevoked: true }` to include soft-revoked rows. Revoke paths pass
     * `{ primary: true }` so a session created moments ago isn't missed.
     */
    async getByUserId(userId, options) {
        return this.getByUserIds([userId], options);
    }

    /**
     * `getByUserId` for several users in one query. The caller bounds the list.
     *
     * @param {number[]} userIds
     * @param {{ includeRevoked?: boolean; primary?: boolean }} [options]
     */
    async getByUserIds(
        userIds,
        { includeRevoked = false, primary = false } = {},
    ) {
        const ids = [...new Set(userIds.filter(Boolean))];
        if (ids.length === 0) return [];
        return (
            await this.clients.db[primary ? 'pread' : 'read'](
                `SELECT * FROM \`sessions\` WHERE \`user_id\` IN (${ids.map(() => '?').join(', ')})` +
                    (includeRevoked ? '' : ' AND `revoked_at` IS NULL'),
                ids,
            )
        )
            .map((r) => this.#normalizeRow(r))
            .filter(Boolean);
    }

    /**
     * @typedef {object} SignInRow
     * @property {number} id
     * @property {number} created_at Unix seconds.
     * @property {string | null} last_ip
     * @property {string | null} last_user_agent
     */

    /**
     * Interactive sign-ins for a user, newest first, for the account's own
     * activity view. Revoked rows are included -- a session someone opened and
     * closed is exactly what the reader is looking for. Derived kinds (app,
     * access token, asset, worker) and sessions handed out under another
     * sign-in are not sign-ins and stay out.
     *
     * Uncached and keyset-paginated on `id`: the caller merges this with
     * another stream, so it asks for one page at a time rather than the whole
     * history.
     *
     * @param {number} userId
     * @param {{ limit: number; beforeId?: number | null }} opts
     * @returns {Promise<SignInRow[]>}
     */
    async listSignIns(userId, { limit, beforeId = null }) {
        const rows = await this.clients.db.read(
            'SELECT `id`, `created_at`, `last_ip`, `last_user_agent` FROM `sessions` ' +
                "WHERE `user_id` = ? AND `kind` = 'web' AND `parent_session_id` IS NULL" +
                (beforeId === null ? '' : ' AND `id` < ?') +
                ' ORDER BY `id` DESC LIMIT ?',
            beforeId === null ? [userId, limit] : [userId, beforeId, limit],
        );
        return rows.map((row) => ({
            id: Number(row.id),
            created_at: Number(row.created_at ?? 0),
            last_ip: row.last_ip ?? null,
            last_user_agent: row.last_user_agent ?? null,
        }));
    }

    /**
     * Create a new session row.
     *
     * @param userId - User ID (numeric)
     * @param opts.meta - Request-context metadata (IP, UA, etc.) stored as
     *   JSON.
     * @param opts.kind - 'web' (default), 'app', 'access_token', 'asset'.
     * @param opts.label - User-editable label for manage-sessions UI.
     * @param opts.parent_session_id - Uuid of root session, for derived kinds.
     * @param opts.last_ip - Request IP at creation.
     * @param opts.last_user_agent - Request User-Agent at creation.
     * @param opts.expires_at - Row-level expiry (unix seconds). NULL means no
     *   row-level expiry (used for `access_token` rows whose JWT `exp` is the
     *   truth). Sliding kinds (web/app/asset) get this populated by the caller
     *   per the lifetime table; `touch()` then slides it.
     * @param opts.app_uid - App UID this row authorizes, for `kind='app'`
     *   (where it participates in the (user_id, app_uid) idempotency index), or
     *   the godmode app an `access_token` row was minted for.
     * @param opts.legacy_token_uid - V1 token_uid this row backfills. Only set
     *   for `created_via='legacy_backfill'`.
     * @param opts.access_token_uid - For `kind='access_token'` v2 rows: the
     *   `token_uid` claim that lives in `access_token_permissions`. Lets
     *   raw-uuid revoke reverse-find the session row when no JWT was
     *   presented.
     * @param opts.created_via - Audit sentinel (e.g. 'legacy_backfill').
     * @param opts.auth_id - Stable per-user identity (survives re-login);
     *   carried on every v2 JWT so manage-sessions can group by identity.
     * @returns The created session row.
     */
    async create(userId, opts = {}) {
        const { row } = await this.#insertSession(userId, opts, {
            ignoreConflict: false,
        });
        return row;
    }

    /**
     * Shared INSERT implementation for `create()` and the idempotent
     * `getOrCreate*` paths. With `ignoreConflict: true`, only a duplicate- key
     * error from the partial unique indexes is swallowed (concurrent caller won
     * the race); every other failure — CHECK, NOT NULL, FK, type — throws. The
     * caller then re-SELECTs to find the winning row. `inserted` is false only
     * for that swallowed duplicate.
     */
    async #insertSession(
        userId,
        {
            meta = {},
            kind = 'web',
            label = null,
            parent_session_id = null,
            last_ip = null,
            last_user_agent = null,
            expires_at = null,
            app_uid = null,
            legacy_token_uid = null,
            access_token_uid = null,
            created_via = null,
            auth_id = null,
        } = {},
        { ignoreConflict = false } = {},
    ) {
        const uuid = uuidv4();
        const now = nowSeconds();
        let inserted = true;
        last_user_agent =
            last_user_agent?.slice(0, USER_AGENT_MAX_LENGTH) ?? null;

        meta.created = new Date().toISOString();
        meta.created_unix = now;

        // Always issue a plain INSERT. The `getOrCreate*` paths set
        // ignoreConflict=true so the partial-unique-index race against a
        // concurrent caller can no-op, but only that specific error class
        // is swallowed — every other failure (CHECK, NOT NULL, FK, type)
        // bubbles up. Engine-specific INSERT-IGNORE swallowed all
        // constraint violations, which masked schema bugs as "row didn't
        // appear in the DB but the caller cached a synthetic row anyway".
        try {
            await this.clients.db.write(
                `INSERT INTO \`sessions\` (\`uuid\`, \`user_id\`, \`meta\`, \`last_activity\`, \`created_at\`, \`kind\`, \`label\`, \`parent_session_id\`, \`last_ip\`, \`last_user_agent\`, \`expires_at\`, \`app_uid\`, \`legacy_token_uid\`, \`access_token_uid\`, \`created_via\`, \`auth_id\`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    uuid,
                    userId,
                    JSON.stringify(meta),
                    now,
                    now,
                    kind,
                    label,
                    parent_session_id,
                    last_ip,
                    last_user_agent,
                    expires_at,
                    app_uid,
                    legacy_token_uid,
                    access_token_uid,
                    created_via,
                    auth_id,
                ],
            );
        } catch (err) {
            if (isMissingParentViolation(err)) {
                // The account is gone; a cached copy still answered lookups.
                await this.stores.user.markDeletedById(userId);
                throw new HttpError(401, 'This account no longer exists.', {
                    legacyCode: 'unauthorized',
                });
            }
            if (!ignoreConflict || !isUniqueViolation(err)) {
                throw err;
            }
            // Concurrent caller won the partial-unique-index race. The
            // caller's re-SELECT will return that winning row; the local
            // `row` object below is a placeholder for the caller's
            // `winner ?? created` fallback shape and is never cached on
            // the ignoreConflict path.
            inserted = false;
        }

        const row = {
            uuid,
            user_id: userId,
            meta,
            created_at: now,
            last_activity: now,
            kind,
            label,
            parent_session_id,
            last_ip,
            last_user_agent,
            revoked_at: null,
            expires_at,
            app_uid,
            legacy_token_uid,
            access_token_uid,
            created_via,
            auth_id,
        };

        // Warm the uuid cache so the immediately-following verify hits
        // Redis instead of the DB. Note: in the ignoreConflict path this
        // may warm a row that wasn't actually inserted (concurrent racer
        // won). That's harmless — the idempotent caller re-SELECTs and
        // overwrites the cache with the winning row.
        if (!ignoreConflict) {
            this.#writeCache(row).catch(() => {});
        }

        return { row, inserted };
    }

    /**
     * Rename a session's label. Ownership is enforced via the user_id filter —
     * a label edit by user A can't touch a row owned by user B even if A
     * guesses B's session uuid.
     *
     * Returns `true` when a row was updated, `false` when no row matched the
     * (uuid, user_id) pair (either the uuid doesn't exist, the row belongs to
     * another user, or it's already soft-revoked).
     */
    async setLabel(uuid, userId, label) {
        if (!uuid || !userId) return false;
        const result = await this.clients.db.write(
            'UPDATE `sessions` SET `label` = ? WHERE `uuid` = ? AND `user_id` = ? AND `revoked_at` IS NULL',
            [label, uuid, userId],
        );
        if (result.anyRowsAffected) {
            // Invalidate every cached view onto the row so the next read
            // (manage-sessions reload, /whoami, etc.) sees the new label. The
            // identity columns read here never change, so a replica will do.
            const rows = await this.clients.db.read(
                'SELECT `uuid`, `user_id`, `kind`, `app_uid`, `parent_session_id`, `legacy_token_uid`, `meta`, `created_via`, `last_ip`, `last_user_agent` FROM `sessions` WHERE `uuid` = ? LIMIT 1',
                [uuid],
            );
            await this.#dropChangedRowKeys(rows[0] ? rows : [{ uuid }]);
        }
        return result.anyRowsAffected;
    }

    async deleteMetaKey(uuid, key) {
        await this.#deleteMetaKeyWhere('`uuid` = ?', [uuid], key);
    }

    async deleteMetaKeyFromWebSessions(userId, key) {
        await this.#deleteMetaKeyWhere(
            "`user_id` = ? AND `kind` = 'web' AND `revoked_at` IS NULL",
            [userId],
            key,
        );
    }

    async #deleteMetaKeyWhere(where, params, key) {
        const rows = (
            await this.clients.db.pread(
                'SELECT `uuid`, `user_id`, `kind`, `app_uid`, `parent_session_id`, `legacy_token_uid`, `meta`, `created_via`, `last_ip`, `last_user_agent` FROM `sessions` WHERE ' +
                    where,
                params,
            )
        )
            .map((row) => this.#normalizeRow(row))
            .filter((row) => row?.meta && Object.hasOwn(row.meta, key));
        if (rows.length === 0) return;
        await Promise.all(
            rows.map((row) => {
                const meta = { ...row.meta };
                delete meta[key];
                return this.clients.db.write(
                    'UPDATE `sessions` SET `meta` = ? WHERE `uuid` = ?',
                    [JSON.stringify(meta), row.uuid],
                );
            }),
        );
        await this.#dropChangedRowKeys(rows);
    }

    /**
     * Soft-revoke a session by uuid. The row remains in the table with
     * `revoked_at` set; subsequent `getByUuid` calls treat it as not found.
     * Invalidates the uuid cache and every composite cache key that pointed at
     * this row (app / legacy-token), so a subsequent re-auth doesn't get a
     * stale "already authorized" mapping.
     *
     * @returns {Promise<
     *     import('../../services/auth/types').SessionRow | null
     * >}
     *   The row, or null when this call revoked nothing.
     */
    async removeByUuid(uuid) {
        if (!uuid) return null;

        // SELECT first so we know which composite cache keys point at
        // this row. A single UPDATE ... RETURNING would be cleaner but
        // isn't portable between sqlite/mysql.
        // `meta` included so #allCacheKeysForRow can read
        // meta.worker_name for the worker cache key; without it the
        // composite worker cache entry would survive revocation and
        // getOrCreateWorker would serve the stale (revoked) row for
        // up to CACHE_TTL_SECONDS. `created_via` + `last_ip` +
        // `last_user_agent` ride along for the symmetric legacy-web
        // key derivation.
        // Primary read: a row minted moments ago (e.g. revoking a token
        // right after creating it) may not have replicated yet, and a
        // replica miss here would return early and silently skip the
        // revoke. Revokes are rare, so the primary read is cheap.
        const rows = await this.clients.db.pread(
            'SELECT `uuid`, `user_id`, `kind`, `app_uid`, `parent_session_id`, `legacy_token_uid`, `meta`, `label`, `created_via`, `last_ip`, `last_user_agent` FROM `sessions` WHERE `uuid` = ? AND `revoked_at` IS NULL LIMIT 1',
            [uuid],
        );
        if (rows.length === 0) return null;

        // Double-delete pattern: invalidate the cache BEFORE the SQL
        // UPDATE, then again after. The pre-DEL drops any cached
        // active-row view so a concurrent reader between the DEL and the
        // UPDATE goes to the DB (seeing the still-active row is fine —
        // that's the truth at that instant). The post-DEL clears any
        // entry a racer might have re-cached during the window. Pays
        // one extra pipelined DEL per revoke; revokes are rare so the
        // cost is negligible.
        const keys = this.#allCacheKeysForRow(rows[0]);
        await this.publishCacheKeys({ keys, broadcast: true });

        const now = nowSeconds();
        const { anyRowsAffected } = await this.clients.db.write(
            'UPDATE `sessions` SET `revoked_at` = ? WHERE `uuid` = ? AND `revoked_at` IS NULL',
            [now, uuid],
        );
        await this.#publishRevoked(rows);
        return anyRowsAffected ? rows[0] : null;
    }

    /**
     * Drop every cache key of rows that just changed or ended. A plain DEL
     * leaves the next miss to a replica that may still show the old row, cached
     * for a full TTL, so the uuid keys are tombstoned here and on peers (misses
     * read the primary).
     */
    async #dropChangedRowKeys(rows) {
        const uuidKeys = new Set(rows.map((r) => this.#cacheKey(r.uuid)));
        await this.tombstoneCacheKeys([...uuidKeys]);
        await this.publishCacheKeys({
            keys: rows
                .flatMap((r) => this.#allCacheKeysForRow(r))
                .filter((key) => !uuidKeys.has(key)),
            broadcast: true,
        });
    }

    /**
     * Post-UPDATE half of the double-delete: tombstone the keys, then cache the
     * revoked rows on this node.
     */
    async #publishRevoked(rows) {
        await this.#dropChangedRowKeys(rows);

        try {
            const revoked = [];
            for (const batch of chunk(
                rows.map((r) => r.uuid),
                REVOKE_CHUNK_SIZE,
            )) {
                const placeholders = batch.map(() => '?').join(', ');
                const found = await this.clients.db.pread(
                    `SELECT * FROM \`sessions\` WHERE \`uuid\` IN (${placeholders})`,
                    batch,
                );
                for (const r of found) {
                    const row = this.#normalizeRow(r);
                    if (row?.revoked_at != null) revoked.push(row);
                }
            }
            if (revoked.length === 0) return;
            await execTogether(
                this.clients.redis,
                revoked.map((row) => [
                    'set',
                    this.#cacheKey(row.uuid),
                    JSON.stringify(row),
                    'EX',
                    CACHE_TTL_SECONDS,
                ]),
            );
        } catch {
            // No entry is the safe miss; the tombstone sends it to the primary.
        }
    }

    /**
     * Soft-revoke a root session and every derived session that points back to
     * it via `parent_session_id`. Broadcasts cache invalidation for each
     * affected row's uuid + composite keys.
     *
     * Returns which rows were revoked — `{ userId, uuids, accessTokenUids }`,
     * or null when there was nothing active to revoke. Callers use it to tear
     * down anything else holding the session open and to drop the grants of the
     * access tokens among them; the rows are read here anyway, so reporting
     * them costs no extra query.
     */
    async revokeCascade(rootUuid) {
        if (!rootUuid) return null;
        return (await this.revokeCascades([rootUuid]))[0] ?? null;
    }

    /**
     * `revokeCascade` over many roots, batched so revoking all of a user's
     * sessions costs a few primary round trips rather than a few per session.
     * Returns `{ userId, uuids, accessTokenUids }` for each user that had rows
     * revoked.
     *
     * A first-party page's session, revoked under its sign-in, is cascaded from
     * in turn: it has derived rows of its own.
     *
     * @param {string[]} rootUuids
     */
    async revokeCascades(rootUuids) {
        const roots = [...new Set(rootUuids.filter(Boolean).map(String))];
        const queued = new Set(roots);
        const byUser = new Map();
        // `roots` grows as it is walked, so each pass takes what is there.
        for (let i = 0; i < roots.length;) {
            const batch = roots.slice(i, i + REVOKE_CHUNK_SIZE);
            i += batch.length;
            const placeholders = batch.map(() => '?').join(', ');
            const scope = `(\`uuid\` IN (${placeholders}) OR \`parent_session_id\` IN (${placeholders})) AND \`revoked_at\` IS NULL`;
            const scopeParams = [...batch, ...batch];

            // Read each affected row's identity columns up-front — every
            // composite cache mapping (app, legacy-token, legacy-web) must
            // be invalidated alongside the uuid key, otherwise a follow-up
            // `getOrCreateApp` would short-circuit to the freshly-revoked row.
            // Primary read: see `removeByUuid`.
            const rows = await this.clients.db.pread(
                'SELECT `uuid`, `user_id`, `kind`, `app_uid`, `parent_session_id`, `access_token_uid`, `legacy_token_uid`, `meta`, `created_via`, `last_ip`, `last_user_agent` ' +
                    `FROM \`sessions\` WHERE ${scope}`,
                scopeParams,
            );
            if (rows.length === 0) continue;

            // Double-delete: see `removeByUuid` for rationale.
            await this.publishCacheKeys({
                keys: rows.flatMap((r) => this.#allCacheKeysForRow(r)),
                broadcast: true,
            });
            await this.clients.db.write(
                `UPDATE \`sessions\` SET \`revoked_at\` = ? WHERE ${scope}`,
                [nowSeconds(), ...scopeParams],
            );
            await this.#publishRevoked(rows);

            for (const r of rows) {
                const userId = Number(r.user_id);
                if (!byUser.has(userId)) {
                    byUser.set(userId, { uuids: [], accessTokenUids: [] });
                }
                const entry = byUser.get(userId);
                entry.uuids.push(String(r.uuid));
                // v2 rows carry `access_token_uid`; v1 rows the legacy uid.
                const tokenUid = r.access_token_uid ?? r.legacy_token_uid;
                if (r.kind === 'access_token' && tokenUid) {
                    entry.accessTokenUids.push(String(tokenUid));
                }
                if (
                    r.kind === 'web' &&
                    r.parent_session_id &&
                    !queued.has(String(r.uuid))
                ) {
                    queued.add(String(r.uuid));
                    roots.push(String(r.uuid));
                }
            }
        }
        return [...byUser].map(([userId, entry]) => ({ userId, ...entry }));
    }

    /**
     * Hard-delete the worker sessions matching every given filter, plus the
     * sessions derived from them via `parent_session_id`. A deleted worker
     * never comes back, so there is no revoked row worth keeping.
     *
     * Returns each deleted row as `{ uuid, userId, accessTokenUid }` so the
     * caller can announce the revocation and drop access-token grants.
     *
     * `exceptAppUid` keeps the session bound to that app (`null`: the
     * user-scoped one), for a worker rebound to it.
     *
     * @param {{
     *     workerName?: string;
     *     userId?: number;
     *     appUid?: string;
     *     appUids?: string[];
     *     exceptAppUid?: string | null;
     * }} filter
     */
    async deleteWorkerSessions({
        workerName,
        userId,
        appUid,
        appUids,
        exceptAppUid,
    } = {}) {
        const where = ["`kind` = 'worker'"];
        const params = [];
        if (workerName) {
            const workerNameExpr = this.clients.db.jsonTextExtract('`meta`', [
                'worker_name',
            ]);
            where.push(`${workerNameExpr} = ?`);
            params.push(workerName);
        }
        if (userId) {
            where.push('`user_id` = ?');
            params.push(userId);
        }
        if (appUid) {
            where.push('`app_uid` = ?');
            params.push(appUid);
        }
        if (appUids !== undefined) {
            if (appUids.length === 0) return [];
            where.push(`\`app_uid\` IN (${appUids.map(() => '?').join(', ')})`);
            params.push(...appUids);
        }
        if (exceptAppUid === null) where.push('`app_uid` IS NOT NULL');
        else if (exceptAppUid !== undefined) {
            where.push('(`app_uid` IS NULL OR `app_uid` <> ?)');
            params.push(exceptAppUid);
        }
        // No filter would mean every worker session on the server.
        if (params.length === 0) return [];

        // Primary: a session minted moments ago must not survive a replica miss.
        const roots = await this.clients.db.pread(
            `SELECT \`uuid\` FROM \`sessions\` WHERE ${where.join(' AND ')}`,
            params,
        );
        if (roots.length === 0) return [];
        const rows = [];
        for (const batch of chunk(
            roots.map((r) => String(r.uuid)),
            REVOKE_CHUNK_SIZE,
        )) {
            const placeholders = batch.map(() => '?').join(', ');
            const scope = `\`uuid\` IN (${placeholders}) OR \`parent_session_id\` IN (${placeholders})`;
            const scopeParams = [...batch, ...batch];

            const found = await this.clients.db.pread(
                'SELECT `uuid`, `user_id`, `kind`, `app_uid`, `legacy_token_uid`, `meta`, `created_via`, `last_ip`, `last_user_agent`, `access_token_uid` ' +
                    `FROM \`sessions\` WHERE ${scope}`,
                scopeParams,
            );

            // Double-delete: see `removeByUuid` for rationale.
            const keys = [];
            for (const r of found) keys.push(...this.#allCacheKeysForRow(r));
            await this.publishCacheKeys({ keys, broadcast: true });
            await this.clients.db.write(
                `DELETE FROM \`sessions\` WHERE ${scope}`,
                scopeParams,
            );
            await this.#dropChangedRowKeys(found);
            rows.push(...found);
        }

        return rows.map((r) => ({
            uuid: String(r.uuid),
            userId: Number(r.user_id),
            accessTokenUid: r.access_token_uid
                ? String(r.access_token_uid)
                : null,
        }));
    }

    /**
     * Delete every session row of a user, revoked ones included, for account
     * deletion. Revoke first (`revokeCascades`) so holders are told; this only
     * removes the rows and their cache keys.
     *
     * @param {number} userId
     */
    async deleteAllForUser(userId) {
        if (!userId) return;
        const rows = await this.clients.db.pread(
            'SELECT `uuid`, `user_id`, `kind`, `app_uid`, `parent_session_id`, `legacy_token_uid`, `meta`, `created_via`, `last_ip`, `last_user_agent` FROM `sessions` WHERE `user_id` = ?',
            [userId],
        );
        // Double-delete: see `removeByUuid` for rationale.
        await this.publishCacheKeys({
            keys: rows.flatMap((r) => this.#allCacheKeysForRow(r)),
            broadcast: true,
        });
        await this.clients.db.write(
            'DELETE FROM `sessions` WHERE `user_id` = ?',
            [userId],
        );
        await this.#dropChangedRowKeys(rows);
    }

    /**
     * Active session row whose access-token identity matches `tokenUid`. Covers
     * both v2 (`access_token_uid` set at mint) and v1 lazy-backfill
     * (`legacy_token_uid` set on first verify) rows so raw-uuid revoke can find
     * the row regardless of whether the token was originally v1 or v2. Returns
     * `null` if no active row matches.
     */
    async findActiveByAccessTokenUid(tokenUid) {
        if (!tokenUid) return null;
        // One indexed lookup per column: an OR across both can't use either
        // index on MySQL. MySQL indexes the legacy uid only through its
        // active-row generated column, equal to it while `revoked_at` is NULL.
        const legacyColumn = this.clients.db.case({
            mysql: 'legacy_token_unique_key',
            otherwise: 'legacy_token_uid',
        });
        const now = nowSeconds();
        // A token minted moments ago is found while the replica catches up.
        const [own, legacy] = await this.clients.db.tryHardReadAll(
            ['access_token_uid', legacyColumn].map((column) => ({
                query: `SELECT * FROM \`sessions\` WHERE \`kind\` = 'access_token' AND \`${column}\` = ? AND \`revoked_at\` IS NULL AND (\`expires_at\` IS NULL OR \`expires_at\` > ?) ORDER BY \`id\` DESC LIMIT 1`,
                params: [tokenUid, now],
            })),
        );
        return this.#normalizeRow(own[0]) ?? this.#normalizeRow(legacy[0]);
    }

    /**
     * The token row a godmode app runs on under one web session. A live row is
     * reused and its `expires_at` moved to `expiresAt`, so the token stays the
     * same across renewals; a move of under an hour is skipped and the row
     * comes back with the expiry it has. A row that lapsed or is older than
     * `maxAgeSeconds` is never extended: a fresh row is minted, and the old one
     * comes back as `replaced` for the caller to revoke. Concurrent first
     * launches can each insert a row; both stay valid.
     *
     * @param {number} userId - User row id.
     * @param {{
     *     parentSessionUid: string;
     *     appUid: string;
     *     expiresAt: number;
     *     maxAgeSeconds: number;
     *     label?: string;
     *     auth_id?: string;
     * }} opts
     *   - `parentSessionUid` is the web session minting it; revoking that session
     *       cascades here. `appUid` is the godmode app. `expiresAt` is the unix
     *       seconds the row lives to unless renewed. `maxAgeSeconds` is the
     *       oldest a row may be and still be renewed. `label` is shown in the
     *       sessions list. `auth_id` is the stable per-user identity.
     *
     * @returns
     */
    async getOrCreateGodmodeToken(
        userId,
        { parentSessionUid, appUid, expiresAt, maxAgeSeconds, label, auth_id },
    ) {
        if (!userId || !parentSessionUid || !appUid) return null;

        const now = nowSeconds();
        const renewable = (row) =>
            !!row &&
            row.revoked_at == null &&
            !isSessionExpired(row, now) &&
            Number(row.created_at) > now - maxAgeSeconds;

        const pointerKey = this.#cacheKeyGodmode(
            userId,
            parentSessionUid,
            appUid,
        );
        const cached = await this.#cachedGodmodeRow(pointerKey, {
            userId,
            parentSessionUid,
            appUid,
        });
        if (renewable(cached)) {
            const row = await this.#renewGodmodeRow(cached, expiresAt, now);
            if (row) return { row, replaced: null };
        }

        const rows = await this.clients.db.pread(
            "SELECT * FROM `sessions` WHERE `kind` = 'access_token' AND `user_id` = ? AND `parent_session_id` = ? AND `app_uid` = ? AND `revoked_at` IS NULL ORDER BY `id` DESC LIMIT 1",
            [userId, parentSessionUid, appUid],
        );
        const found = this.#normalizeRow(rows[0]);
        if (renewable(found)) {
            const row = await this.#renewGodmodeRow(found, expiresAt, now);
            if (row) {
                await this.#writeGodmodePointer(pointerKey, row.uuid);
                return { row, replaced: null };
            }
        }

        const { row } = await this.#insertSession(userId, {
            kind: 'access_token',
            label,
            parent_session_id: parentSessionUid,
            expires_at: expiresAt,
            app_uid: appUid,
            access_token_uid: uuidv4(),
            auth_id,
        });
        await this.#writeGodmodePointer(pointerKey, row.uuid);
        return { row, replaced: found ?? null };
    }

    /**
     * The `web` session one of the deployment's own pages runs on under a
     * sign-in: the live one for (`parentSessionUid`, `origin`) if there is one,
     * else a new row. Revoking the parent cascades here. Concurrent first asks
     * can each insert a row; both stay valid.
     *
     * @param {number} userId - User row id.
     * @param {{
     *     parentSessionUid: string;
     *     origin: string;
     *     expiresAt: number;
     *     meta?: Record<string, unknown>;
     *     auth_id?: string;
     *     idleEnds?: boolean;
     * }} opts
     *   - `origin` is the page's origin, kept in `meta.first_party_origin`. `meta`
     *       is the request context, as on any `web` row. `idleEnds` skips a row
     *       past the idle window (see `isSessionExpired`).
     */
    async getOrCreateFirstPartySession(
        userId,
        { parentSessionUid, origin, expiresAt, meta = {}, auth_id, idleEnds },
    ) {
        if (!userId || !parentSessionUid || !origin) return null;

        const now = nowSeconds();
        // One per listed origin under a sign-in, so a handful at most.
        const rows = await this.clients.db.pread(
            "SELECT * FROM `sessions` WHERE `kind` = 'web' AND `user_id` = ? AND `parent_session_id` = ? AND `created_via` = ? AND `revoked_at` IS NULL ORDER BY `id` DESC LIMIT 20",
            [userId, parentSessionUid, FIRST_PARTY_SESSION_VIA],
        );
        const found = rows
            .map((row) => this.#normalizeRow(row))
            .find(
                (row) =>
                    row &&
                    !isSessionExpired(row, now, { idleEnds }) &&
                    row.meta?.first_party_origin === origin,
            );
        if (found) return found;

        return this.create(userId, {
            kind: 'web',
            parent_session_id: parentSessionUid,
            created_via: FIRST_PARTY_SESSION_VIA,
            meta: { ...meta, first_party_origin: origin },
            last_ip: meta.ip ?? null,
            last_user_agent: meta.user_agent ?? null,
            expires_at: expiresAt,
            auth_id,
        });
    }

    /**
     * Idempotent "give me the app session for this (user, app)" lookup. Returns
     * the existing active app session if one exists, or creates a new one.
     * Concurrent callers converge on a single row via the partial unique index
     * `idx_sessions_user_app_active`.
     *
     * Cache flow:
     *
     * 1. Try `sessions:v2:app:<userId>:<appUid>` (full row).
     * 2. If miss, SELECT; on hit, warm both composite + uuid cache.
     * 3. If still nothing, INSERT (idempotent under concurrency); the losing racer
     *    falls through to SELECT and finds the winner's row.
     *
     * @param userId - User row id (numeric).
     * @param appUid - App UID (string).
     * @param opts.last_ip / opts.last_user_agent - Request context for
     *   first-time creation. Ignored when a row already exists.
     * @param opts.auth_id - Stable per-user identity (survives re-login);
     *   carried on every v2 JWT so manage-sessions can group by identity.
     * @param opts.notBefore - Unix seconds. A live row created earlier belongs
     *   to a previous app with this uid; it is revoked and replaced.
     * @param opts.idleEnds - A row past the idle window counts as lapsed (see
     *   `isSessionExpired`).
     * @param opts.onCreate - Awaited with the row this call inserted, before it
     *   is cached; a throw leaves it uncached.
     */
    async getOrCreateApp(userId, appUid, opts = {}) {
        if (!userId || !appUid) return null;

        const cacheKey = this.#cacheKeyApp(userId, appUid);
        const now = nowSeconds();
        const notBefore = opts.notBefore ?? null;
        const live = (row) =>
            row.revoked_at == null &&
            !isSessionExpired(row, now, { idleEnds: opts.idleEnds });

        const cached = await this.#readCacheKey(cacheKey);
        const cachedLive = cached && live(cached);
        if (cachedLive && !predates(cached, notBefore)) {
            return cached;
        }

        const selectRow = (opts) => this.#selectAppRow(userId, appUid, opts);
        const { row: found, primary: onlyOnPrimary } =
            await this.#selectUnlessEnded(selectRow);
        if (found && live(found) && !predates(found, notBefore)) {
            // Auth that misses the cache reads the replica, which already has
            // a row it returned here; a row only the primary had is cached
            // before the token goes out.
            const caching = awaitLater(this.#cacheComposite(cacheKey, found));
            if (onlyOnPrimary) await caching;
            return found;
        }
        // A lapsed row still holds the unique index slot until it is revoked.
        const stale = found ?? (cachedLive ? cached : null);
        if (stale && predates(stale, notBefore)) {
            await this.revokeCascade(stale.uuid);
        } else if (stale) {
            const resumed = await this.#revokeIfLapsed(stale.uuid, {
                now,
                idleEnds: opts.idleEnds,
            });
            if (resumed) {
                await this.#cacheComposite(cacheKey, resumed);
                return resumed;
            }
        }

        // INSERT-or-IGNORE so concurrent racers don't throw on the
        // partial unique index; we re-SELECT below to find the row
        // that actually won.
        const { row: created, inserted } = await this.#insertSession(
            userId,
            {
                kind: 'app',
                app_uid: appUid,
                parent_session_id: null,
                last_ip: opts.last_ip ?? null,
                last_user_agent: opts.last_user_agent ?? null,
                expires_at: now + APP_WINDOW_SECONDS,
                auth_id: opts.auth_id ?? null,
                created_via: opts.created_via ?? null,
                meta: opts.meta ?? {},
            },
            { ignoreConflict: true },
        );

        // Only a lost race needs the winner read back, and from the primary: a
        // replica that hasn't seen it would leave `created`, which was never
        // written.
        const winner = inserted ? null : await selectRow({ primary: true });
        if (inserted) await opts.onCreate?.(created);
        const row = winner ?? created;
        await this.#cacheComposite(cacheKey, row);
        return row;
    }

    /**
     * Revoke a lapsed `app` row and the rows derived from it, judged on the
     * primary: a replica can still show the activity from before another node's
     * touch. The UPDATE is conditional on the row still being lapsed, so a
     * touch landing after the read keeps it. Returns the row when it turned out
     * live.
     *
     * @param {string} uuid
     * @param {{ now: number; idleEnds?: boolean }} opts
     */
    async #revokeIfLapsed(uuid, { now, idleEnds = false }) {
        const [current] = await this.clients.db.pread(
            'SELECT * FROM `sessions` WHERE `uuid` = ? AND `revoked_at` IS NULL LIMIT 1',
            [uuid],
        );
        const row = this.#normalizeRow(current);
        if (!row) return null;
        if (!isSessionExpired(row, now, { idleEnds })) return row;

        const lastActive = this.clients.db.nullCoalesce(
            'NULLIF(`last_activity`, 0)',
            '`created_at`',
            '0',
        );
        const lapsed = [
            '`expires_at` <= ?',
            `(\`expires_at\` IS NULL AND ${lastActive} <= ?)`,
            ...(idleEnds ? [`${lastActive} <= ?`] : []),
        ].join(' OR ');
        const keys = this.#allCacheKeysForRow(row);
        await this.publishCacheKeys({ keys, broadcast: true });
        const result = await this.clients.db.write(
            `UPDATE \`sessions\` SET \`revoked_at\` = ? WHERE \`uuid\` = ? AND \`revoked_at\` IS NULL AND (${lapsed})`,
            [
                now,
                uuid,
                now,
                now - APP_WINDOW_SECONDS,
                ...(idleEnds ? [now - IDLE_WINDOW_SECONDS] : []),
            ],
        );
        if (!result.anyRowsAffected) return null;
        await this.#publishRevoked([row]);
        // The root is revoked now, so this reaches only what hangs off it.
        await this.revokeCascade(uuid);
        return null;
    }

    /**
     * Idempotent "give me the worker session for this (user, app, worker_name)"
     * lookup. Same shape as `getOrCreateApp` but keyed on a triple so multiple
     * workers can sit under the same app (each with its own `worker_name`) and
     * each gets its own session row.
     *
     * `appUid` is allowed null for user-scoped workers — the partial unique
     * index treats those distinctly (SQLite via NULL-distinct semantics,
     * MySQL/Postgres via COALESCE in the generated key).
     *
     * @param userId - User row id (numeric).
     * @param opts.appUid - App UID or null for user-scoped workers.
     * @param opts.workerName - Per-worker discriminator. Required.
     * @param opts.meta - Additional metadata merged into the row's `meta` blob
     *   alongside the canonical `worker: true` and `worker_name` markers.
     * @param opts.last_ip / opts.last_user_agent - Request context for
     *   first-time creation. Ignored when a row already exists.
     * @param opts.auth_id - Stable per-user identity (survives re-login).
     * @param opts.notBefore - Unix seconds. A live row created earlier belongs
     *   to a previous app with this uid; it is revoked and replaced.
     * @param opts.onCreate - As in `getOrCreateApp`.
     */
    async getOrCreateWorker(userId, opts = {}) {
        if (!userId || !opts.workerName) return null;
        const key = `${this.#cacheKeyWorker(
            userId,
            opts.appUid ?? null,
            String(opts.workerName),
        )}|${opts.notBefore ?? ''}`;
        const running = this.#workerLookups.get(key);
        if (running) return running;
        const started = this.#getOrCreateWorker(userId, opts).finally(() =>
            this.#workerLookups.delete(key),
        );
        this.#workerLookups.set(key, started);
        return started;
    }

    async #getOrCreateWorker(userId, opts) {
        const existing = await this.getWorker(userId, opts);
        if (existing && !predates(existing, opts.notBefore ?? null)) {
            return existing;
        }
        if (existing) await this.revokeCascade(existing.uuid);

        const appUid = opts.appUid ?? null;
        const workerName = String(opts.workerName);
        const cacheKey = this.#cacheKeyWorker(userId, appUid, workerName);
        const now = nowSeconds();

        const { row: created, inserted } = await this.#insertSession(
            userId,
            {
                kind: 'worker',
                app_uid: appUid,
                parent_session_id: null,
                last_ip: opts.last_ip ?? null,
                last_user_agent: opts.last_user_agent ?? null,
                expires_at: now + WORKER_WINDOW_SECONDS,
                auth_id: opts.auth_id ?? null,
                meta: {
                    ...(opts.meta ?? {}),
                    worker: true,
                    worker_name: workerName,
                },
            },
            { ignoreConflict: true },
        );

        // INSERT-IGNORE may have lost the race against another caller;
        // re-SELECT under the partial unique index to find whichever
        // row actually won.
        // After a revoke the replica may still show the old row as live.
        const { row: winner } = await this.#selectUnlessEnded(
            (o) => this.#selectWorkerRow(userId, appUid, workerName, o),
            { primary: existing !== null },
        );
        if (inserted) await opts.onCreate?.(created);
        const row = winner ?? created;
        await this.#cacheComposite(cacheKey, row);
        return row;
    }

    /**
     * Read-only counterpart to `getOrCreateWorker` — looks up the (user, app,
     * worker_name) session row without creating one. `null` when no such
     * session exists.
     */
    async getWorker(userId, opts = {}) {
        if (!userId || !opts.workerName) return null;
        const appUid = opts.appUid ?? null;
        const workerName = String(opts.workerName);

        const cacheKey = this.#cacheKeyWorker(userId, appUid, workerName);
        const now = nowSeconds();

        const cached = await this.#readCacheKey(cacheKey);
        if (
            cached &&
            cached.revoked_at == null &&
            !isSessionExpired(cached, now)
        ) {
            return cached;
        }

        const { row: existing } = await this.#selectUnlessEnded((o) =>
            this.#selectWorkerRow(userId, appUid, workerName, o),
        );
        if (existing) await this.#cacheComposite(cacheKey, existing);
        return existing;
    }

    /**
     * A page of live worker sessions for one worker name, oldest id first —
     * what the stray-session sweep pages through to find rows whose app no
     * longer exists. `idx_sessions_kind_user` gives `kind = 'worker'` as a
     * leading equality, so this range-scans worker sessions only, not the whole
     * table; the `worker_name` predicate is evaluated on that slice. No
     * migration.
     *
     * @param {{
     *     workerName: string;
     *     afterId?: number;
     *     limit?: number;
     * }} args
     *   - `workerName` selects the worker; `afterId` is the keyset cursor (0 for
     *       the first page); `limit` bounds the page size.
     */
    async listWorkerSessions({ workerName, afterId = 0, limit = 500 } = {}) {
        if (!workerName) return [];
        const workerNameExpr = this.clients.db.jsonTextExtract('`meta`', [
            'worker_name',
        ]);
        const rows = await this.clients.db.read(
            `SELECT \`id\`, \`uuid\`, \`user_id\`, \`app_uid\` FROM \`sessions\` ` +
                `WHERE \`kind\` = 'worker' AND \`revoked_at\` IS NULL AND ` +
                `\`app_uid\` IS NOT NULL AND ${workerNameExpr} = ? AND \`id\` > ? ` +
                'ORDER BY `id` LIMIT ?',
            [workerName, afterId, Math.max(1, Math.floor(limit))],
        );
        return rows.map((row) => ({
            id: Number(row.id),
            uuid: String(row.uuid),
            userId: Number(row.user_id),
            appUid: String(row.app_uid),
        }));
    }

    /** Highest row id, the bound for a primary-key walk. */
    async maxId() {
        const rows = await this.clients.db.read(
            'SELECT MAX(`id`) AS `max_id` FROM `sessions`',
        );
        return Number(rows[0]?.max_id) || 0;
    }

    /**
     * Hard-delete rows with ids in `(afterId, afterId + span]` that were
     * revoked or expired before `webCutoff` (web rows, which `listSignIns`
     * reads) or `cutoff` (every other kind), both unix seconds. A sliding row
     * with a NULL `expires_at` ended its window after its last activity (see
     * `isSessionExpired`); a NULL on any other kind never ends. Bounded by
     * primary key instead of an index on either column, since `touch` rewrites
     * `expires_at` constantly. Cached copies need no invalidation: they still
     * read as revoked or expired.
     */
    async purgeEndedInRange(afterId, span, { cutoff, webCutoff }) {
        const lastActive = this.clients.db.nullCoalesce(
            'NULLIF(`last_activity`, 0)',
            '`created_at`',
            '0',
        );
        const lapsed = `(\`expires_at\` IS NULL AND ${lastActive} < ?)`;
        const result = await this.clients.db.write(
            'DELETE FROM `sessions` WHERE `id` > ? AND `id` <= ? AND (' +
                `(\`kind\` = 'web' AND (\`revoked_at\` < ? OR \`expires_at\` < ? OR ${lapsed})) OR ` +
                "(`kind` <> 'web' AND (`revoked_at` < ? OR `expires_at` < ?)) OR " +
                `(\`kind\` = 'app' AND ${lapsed}) OR ` +
                `(\`kind\` = 'asset' AND ${lapsed}))`,
            [
                afterId,
                afterId + span,
                webCutoff,
                webCutoff,
                webCutoff - WEB_WINDOW_SECONDS,
                cutoff,
                cutoff,
                cutoff - APP_WINDOW_SECONDS,
                cutoff - ASSET_WINDOW_SECONDS,
            ],
        );
        return result.affectedRows;
    }

    /**
     * Hard-delete debug app sessions that expired before `cutoff` (unix
     * seconds). Cached copies still read as expired, so need no invalidation.
     */
    async deleteExpiredDebugAppSessions(cutoff) {
        const result = await this.clients.db.write(
            'DELETE FROM `sessions` WHERE `kind` = ? AND `expires_at` IS NOT NULL AND `expires_at` < ?',
            [DEBUG_APP_SESSION_KIND, cutoff],
        );
        return result.affectedRows;
    }

    /**
     * Bump `last_activity` and slide `expires_at` per the row's kind in a
     * single UPDATE. Sliding kinds (web/app/asset) get their `expires_at`
     * extended to `now + window`; `access_token` (and unknown kinds) keep their
     * existing `expires_at` (hard expiry). The `last_activity < ?` guard makes
     * the UPDATE idempotent across nodes so concurrent touches don't fight.
     *
     * When `ip` / `userAgent` are provided and differ from the stored values,
     * they are written into `last_ip` / `last_user_agent` in the same UPDATE —
     * and the uuid cache is invalidated so the next read doesn't serve the
     * pre-roam values. Unchanged values are no-ops at the SQL level (the CASE
     * guards keep the column write conditional) and skip the cache invalidate.
     */
    async updateActivity(
        uuid,
        lastActivity,
        { ip = null, userAgent = null } = {},
    ) {
        userAgent = userAgent?.slice(0, USER_AGENT_MAX_LENGTH) ?? null;
        const webExpires = lastActivity + WEB_WINDOW_SECONDS;
        const appExpires = lastActivity + APP_WINDOW_SECONDS;
        const assetExpires = lastActivity + ASSET_WINDOW_SECONDS;
        await this.clients.db.write(
            'UPDATE `sessions` SET `last_activity` = ?, `expires_at` = CASE `kind` ' +
                "WHEN 'web' THEN ? " +
                "WHEN 'app' THEN ? " +
                "WHEN 'asset' THEN ? " +
                'ELSE `expires_at` ' +
                'END, ' +
                '`last_ip` = CASE WHEN ? IS NOT NULL AND (`last_ip` IS NULL OR `last_ip` <> ?) THEN ? ELSE `last_ip` END, ' +
                '`last_user_agent` = CASE WHEN ? IS NOT NULL AND (`last_user_agent` IS NULL OR `last_user_agent` <> ?) THEN ? ELSE `last_user_agent` END ' +
                'WHERE `uuid` = ? AND (`last_activity` IS NULL OR `last_activity` < ?)',
            [
                lastActivity,
                webExpires,
                appExpires,
                assetExpires,
                ip,
                ip,
                ip,
                userAgent,
                userAgent,
                userAgent,
                uuid,
                lastActivity,
            ],
        );

        // When IP or UA actually changed, the cached row at
        // `sessions:v2:uuid:<uuid>` is now stale (it carries the old
        // `last_ip` / `last_user_agent`). Manage-sessions reads off the
        // cached row, so without this invalidate the UI keeps showing the
        // pre-roam values until the 15-minute TTL expires. A copy cached
        // before a long idle goes too: the idle window reads its activity.
        if (ip != null || userAgent != null) {
            const cached = await this.#readCache(uuid);
            if (cached) {
                const ipChanged = ip != null && cached.last_ip !== ip;
                const uaChanged =
                    userAgent != null && cached.last_user_agent !== userAgent;
                const idleCopy =
                    lastActiveAt(cached) <
                    lastActivity - ACTIVITY_CACHE_SLACK_SECONDS;
                if (ipChanged || uaChanged || idleCopy) {
                    await this.publishCacheKeys({
                        keys: [this.#cacheKey(uuid)],
                        broadcast: true,
                    });
                }
            }
        }
    }

    /**
     * Best-effort throttled activity touch. Updates the session row's
     * `last_activity` column and the owning user's `user.last_activity_ts` if
     * either hasn't been touched within `TOUCH_THROTTLE_MS`.
     *
     * When `ip` / `userAgent` are passed, they ride along into `updateActivity`
     * so a roaming session also refreshes its `last_ip` / `last_user_agent`.
     * Throttle still applies — the IP/UA fields only get a chance to update
     * once per `TOUCH_THROTTLE_MS`.
     *
     * Callers fire-and-forget — failures are swallowed.
     *
     * @param {{
     *     uuid?: string;
     *     userId?: number;
     *     ip?: string | null;
     *     userAgent?: string | null;
     * }} [args]
     */
    async touch({ uuid, userId, ip = null, userAgent = null } = {}) {
        const nowMs = Date.now();

        const sessionDue =
            uuid &&
            nowMs - (this.#lastSessionTouchMs.get(uuid) ?? 0) >=
                TOUCH_THROTTLE_MS;
        const userDue =
            userId &&
            nowMs - (this.#lastUserTouchMs.get(userId) ?? 0) >=
                TOUCH_THROTTLE_MS;

        if (!sessionDue && !userDue) return;

        // Reserve the throttle slot before awaiting so concurrent
        // callers on the same node coalesce.
        if (sessionDue) {
            if (this.#lastSessionTouchMs.size >= TOUCH_THROTTLE_MAX_ENTRIES) {
                this.#lastSessionTouchMs.clear();
            }
            this.#lastSessionTouchMs.set(uuid, nowMs);
        }
        if (userDue) {
            if (this.#lastUserTouchMs.size >= TOUCH_THROTTLE_MAX_ENTRIES) {
                this.#lastUserTouchMs.clear();
            }
            this.#lastUserTouchMs.set(userId, nowMs);
        }

        const [sessionClaimed, userClaimed] = await Promise.all([
            sessionDue &&
                this.#claimTouchGate(`${TOUCH_GATE_PREFIX}:s:${uuid}`),
            userDue && this.#claimTouchGate(`${TOUCH_GATE_PREFIX}:u:${userId}`),
        ]);

        const tasks = [];
        if (sessionClaimed) {
            tasks.push(
                (async () => {
                    try {
                        await this.updateActivity(
                            uuid,
                            Math.floor(nowMs / 1000),
                            { ip, userAgent },
                        );
                    } catch {
                        // best-effort
                    }
                })(),
            );
        }
        if (userClaimed) {
            tasks.push(
                (async () => {
                    try {
                        await this.stores.user.touchLastActivity(
                            userId,
                            sqlTimestamp(nowMs),
                        );
                    } catch {
                        // best-effort
                    }
                })(),
            );
        }
        await Promise.all(tasks);
    }

    /** True when this node won the touch window; fails open on Redis errors. */
    async #claimTouchGate(key) {
        try {
            const result = await this.clients.redis.set(
                key,
                '1',
                'EX',
                TOUCH_GATE_TTL_SECONDS,
                'NX',
            );
            return result === 'OK';
        } catch {
            return true;
        }
    }

    // -- Internals ---------------------------------------------------

    #cacheKey(uuid) {
        return `${CACHE_KEY_PREFIX}:uuid:${uuid}`;
    }

    #cacheKeyApp(userId, appUid) {
        return `${CACHE_KEY_PREFIX}:app:${userId}:${appUid}`;
    }

    /**
     * Cache key for a row backfilled from a v1 access token. Nothing creates
     * these any more, but rows and cached entries from before v1 was retired
     * still have to be invalidated on revoke.
     */
    #cacheKeyLegacyAt(tokenUid) {
        return `${CACHE_KEY_PREFIX}:legacy-at:${tokenUid}`;
    }

    /**
     * Cache key for the (user, app, worker_name) worker-session triple.
     * `app_uid` is encoded as empty-string for user-scoped workers so the
     * namespace doesn't fracture on NULL.
     */
    #cacheKeyWorker(userId, appUid, workerName) {
        return `${CACHE_KEY_PREFIX}:worker:${userId}:${appUid ?? ''}:${workerName}`;
    }

    /**
     * Cache key naming the godmode token row for (user, web session, app). It
     * holds only the row's uuid; the row is read through the uuid cache and
     * checked on every use, and revoking the row drops the key.
     */
    #cacheKeyGodmode(userId, parentSessionUid, appUid) {
        return `${CACHE_KEY_PREFIX}:godmode:${userId}:${parentSessionUid}:${appUid}`;
    }

    /**
     * Cache key for the (legacy-web) backfill lookup. IP and UA are
     * percent-encoded into a single key segment so a UA containing `:` doesn't
     * fracture the namespace. Same as `#cacheKeyLegacyAt`: kept for
     * invalidating entries that predate the v1 retirement.
     */
    #cacheKeyLegacyWeb(userId, ip, ua) {
        const tag = encodeURIComponent(`${ip ?? ''}|${ua ?? ''}`);
        return `${CACHE_KEY_PREFIX}:legacy-web:${userId}:${tag}`;
    }

    /**
     * Every cache key currently mapped to a given row. Used by revoke paths so
     * a single revocation invalidates every cached view onto the same row in
     * lockstep.
     */
    #allCacheKeysForRow(row) {
        if (!row?.uuid) return [];
        const keys = [this.#cacheKey(row.uuid)];
        if (row.kind === 'app' && row.user_id && row.app_uid) {
            keys.push(this.#cacheKeyApp(row.user_id, row.app_uid));
        }
        if (row.kind === 'worker' && row.user_id) {
            const meta =
                typeof row.meta === 'string'
                    ? (() => {
                          try {
                              return JSON.parse(row.meta);
                          } catch {
                              return null;
                          }
                      })()
                    : row.meta;
            const workerName = meta?.worker_name;
            if (typeof workerName === 'string' && workerName) {
                keys.push(
                    this.#cacheKeyWorker(
                        row.user_id,
                        row.app_uid ?? null,
                        workerName,
                    ),
                );
            }
        }
        // Rows backfilled from a pre-v2 web token were cached by (user_id,
        // last_ip, last_user_agent). Nothing creates them any more, but the
        // ones that exist still need that composite key invalidated on revoke,
        // or it would serve the stale row for up to CACHE_TTL_SECONDS and let a
        // same-IP/UA replay re-authenticate.
        if (row.kind === 'web' && row.created_via === 'legacy_backfill') {
            keys.push(
                this.#cacheKeyLegacyWeb(
                    row.user_id,
                    row.last_ip ?? null,
                    row.last_user_agent ?? null,
                ),
            );
        }
        if (
            row.kind === 'access_token' &&
            row.user_id &&
            row.parent_session_id &&
            row.app_uid
        ) {
            keys.push(
                this.#cacheKeyGodmode(
                    row.user_id,
                    row.parent_session_id,
                    row.app_uid,
                ),
            );
        }
        if (row.legacy_token_uid) {
            keys.push(this.#cacheKeyLegacyAt(row.legacy_token_uid));
        }
        return keys;
    }

    async #readCache(uuid) {
        return this.#readCacheKey(this.#cacheKey(uuid));
    }

    async #readCacheKey(key) {
        try {
            return this.#parseCached(await this.clients.redis.get(key));
        } catch {
            return null;
        }
    }

    #parseCached(raw) {
        try {
            return raw ? JSON.parse(raw) : null;
        } catch {
            return null;
        }
    }

    async #writeCache(session) {
        if (!session?.uuid) return;
        await this.#writeCacheKey(this.#cacheKey(session.uuid), session);
    }

    async #writeCacheKey(key, value, ttlSeconds = CACHE_TTL_SECONDS) {
        try {
            await this.clients.redis.set(
                key,
                JSON.stringify(value),
                'EX',
                ttlSeconds,
            );
        } catch {
            // Best-effort local backfill.
        }
    }

    /**
     * Run a row select on the replica, or on the primary when asked or when the
     * replica's row ended moments ago (its uuid key is tombstoned) and the
     * replica may not have the revoke or delete yet. `primary` says which
     * answered.
     */
    async #selectUnlessEnded(select, { primary = false } = {}) {
        if (primary) return { row: await select({ primary: true }), primary };
        const row = await select({ primary: false });
        if (
            !row ||
            !(await this.isCacheKeyTombstoned([this.#cacheKey(row.uuid)]))
        ) {
            return { row, primary: false };
        }
        return { row: await select({ primary: true }), primary: true };
    }

    /** Cache a row under its composite key and its uuid key, unless it ended. */
    async #cacheComposite(compositeKey, row) {
        await this.writeCacheUnlessDeleted(
            [this.#cacheKey(row.uuid), compositeKey],
            async () => {
                await this.#writeCacheKey(compositeKey, row);
                await this.#writeCache(row);
            },
        );
    }

    /**
     * Unrevoked app session for (userId, appUid), lapsed or not: the row
     * holding the partial unique index `idx_sessions_user_app_active`. Kept
     * private — public callers should go through `getOrCreateApp` so cache and
     * idempotency stay in sync.
     */
    async #selectAppRow(userId, appUid, { primary = false } = {}) {
        const read = primary ? 'pread' : 'read';
        const rows = await this.clients.db[read](
            "SELECT * FROM `sessions` WHERE `kind` = 'app' AND `user_id` = ? AND `app_uid` = ? AND `revoked_at` IS NULL LIMIT 1",
            [userId, appUid],
        );
        return this.#normalizeRow(rows[0]);
    }

    /**
     * Active worker session for (userId, appUid, workerName). Matches the
     * partial unique index `idx_sessions_user_worker_active`. `appUid` is
     * allowed null for user-scoped workers; COALESCE keeps the comparison
     * correct since SQL `= NULL` doesn't match.
     */
    async #selectWorkerRow(
        userId,
        appUid,
        workerName,
        { primary = false } = {},
    ) {
        const now = nowSeconds();
        const read = primary ? 'pread' : 'read';
        const workerNameExpr = this.clients.db.jsonTextExtract('`meta`', [
            'worker_name',
        ]);
        const appUidExpr = this.clients.db.nullCoalesce('`app_uid`', "''");
        const appUidBound = this.clients.db.nullCoalesce('?', "''");
        const rows = await this.clients.db[read](
            `SELECT * FROM \`sessions\` WHERE \`kind\` = 'worker' AND \`user_id\` = ? AND ${appUidExpr} = ${appUidBound} AND ${workerNameExpr} = ? AND \`revoked_at\` IS NULL AND (\`expires_at\` IS NULL OR \`expires_at\` > ?) LIMIT 1`,
            [userId, appUid ?? null, workerName, now],
        );
        return this.#normalizeRow(rows[0]);
    }

    /**
     * The row a godmode pointer names, read the way token auth reads it. Null
     * when there is no pointer or the row it names isn't this triple's.
     */
    async #cachedGodmodeRow(key, { userId, parentSessionUid, appUid }) {
        const pointer = await this.#readCacheKey(key);
        if (typeof pointer?.uuid !== 'string') return null;
        const row = await this.getByUuidAny(pointer.uuid);
        if (
            row?.kind !== 'access_token' ||
            Number(row.user_id) !== Number(userId) ||
            row.parent_session_id !== parentSessionUid ||
            row.app_uid !== appUid
        ) {
            return null;
        }
        return row;
    }

    /**
     * Move a live godmode row's expiry up to `expiresAt`, or leave it when the
     * move is under the renew step. Null when the row turned out to be revoked
     * or lapsed by the time of the write.
     */
    async #renewGodmodeRow(row, expiresAt, now) {
        if (
            Number(row.expires_at) >=
            expiresAt - GODMODE_TOKEN_RENEW_STEP_SECONDS
        ) {
            return row;
        }
        // The pointer stays: it names this same row after the write.
        const keys = this.#allCacheKeysForRow(row).filter(
            (key) =>
                key !==
                this.#cacheKeyGodmode(
                    row.user_id,
                    row.parent_session_id,
                    row.app_uid,
                ),
        );
        await this.publishCacheKeys({ keys, broadcast: true });
        const result = await this.clients.db.write(
            'UPDATE `sessions` SET `expires_at` = ? WHERE `uuid` = ? AND `revoked_at` IS NULL AND (`expires_at` IS NULL OR `expires_at` > ?)',
            [expiresAt, row.uuid, now],
        );
        await this.publishCacheKeys({ keys, broadcast: true });
        return result?.anyRowsAffected
            ? { ...row, expires_at: expiresAt }
            : null;
    }

    async #writeGodmodePointer(key, uuid) {
        await this.#writeCacheKey(key, { uuid }, GODMODE_TOKEN_WINDOW_SECONDS);
    }

    #normalizeRow(row) {
        if (!row) return null;
        // Meta may be stored as JSON string (SQLite) or already parsed
        if (typeof row.meta === 'string') {
            try {
                row.meta = JSON.parse(row.meta);
            } catch {
                row.meta = {};
            }
        }
        return row;
    }
}
