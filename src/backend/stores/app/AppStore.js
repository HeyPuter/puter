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

import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'node:crypto';
import { domainToUnicode } from 'node:url';
import {
    CACHE_TOMBSTONE_SUFFIX,
    CACHE_TOMBSTONE_TTL_SECONDS,
    PuterStore,
} from '../types';
import { HttpError } from '../../core/http/HttpError.js';
import { chunk, runWithConcurrencyLimit } from '../../util/concurrency.js';
import { isUniqueViolation } from '../../util/dbError.js';
import { fitsCharset } from '../../util/narrowCharset.js';
import { escapeLike } from '../../util/sqlLike.js';
import {
    validateUrl,
    WEB_AND_EXTENSION_PROTOCOLS,
} from '../../util/validation.js';

/**
 * Persistence + cache for the `apps` table.
 *
 * CRUD over app rows with multi-key caching (uid, name, id). No validation or
 * permission logic — those live in AppDriver. Callers that need enforcement
 * should go through the driver; callers that just need data (internal services)
 * can hit the store directly.
 */

const CACHE_KEY_PREFIX = 'apps';
const CACHE_TTL_SECONDS = 24 * 60 * 60;
const LIST_CACHE_KEY_PREFIX = `${CACHE_KEY_PREFIX}:list`;
const LIST_CACHE_TTL_SECONDS = 15 * 60;
// Outlives every page cached under it, so a lapsed generation can't bring
// one back.
const LIST_GENERATION_TTL_SECONDS = 2 * LIST_CACHE_TTL_SECONDS;
// Hosted-site → owned-app lookups, under the owner's list generation. Bump the
// version when the matching changes.
const HOSTED_APP_CACHE_KEY_PREFIX = `${CACHE_KEY_PREFIX}:hosted:v1`;
const HOSTED_APP_CACHE_TTL_SECONDS = 5 * 60;
// Server-set `metadata` key holding the uid of the app that created this one.
// Unlike `app_owner`, it survives that app's deletion.
const CREATED_BY_APP_KEY = '_createdByApp';
// Set next to the creator key when the app had no metadata, so reads return
// null until something else is written there.
const METADATA_NULL_KEY = '_metadataNull';
const FILETYPE_CACHE_KEY_PREFIX = 'apps:by-filetype';
const FILETYPE_CACHE_TTL_SECONDS = 60;
// Filetype associations are matched against the bare lowercase extension
// (see SuggestedAppsService), but clients historically stored whatever the
// developer typed — `.docx` was common. Canonicalize on write and tolerate
// the dotted legacy form on read.
const normalizeFiletype = (type) =>
    typeof type === 'string'
        ? type.trim().toLowerCase().replace(/^\.+/, '')
        : '';
const APP_ID_PROPERTIES = ['id', 'uid', 'name'];
// Old-name redirect window. Reads ignore expired entries; the app's next
// rename prunes them.
const OLD_APP_NAME_TTL_MONTHS = 3;
// Cap on placeholders per `IN (?, ?, …)` query. SQLite's default parameter
// limit is 999; staying well under that keeps `getByIds` portable across
// backends without splitting the cap by driver.
const BULK_QUERY_CHUNK_SIZE = 200;
// Placeholders per index_url `IN (…)` chunk; under SQLite's old 999 default.
const INDEX_URL_CHUNK_SIZE = 900;
// Window an account's repeat opens of one app collapse into a single count.
const APP_OPEN_COUNT_PERIOD_SECONDS = 60 * 60;

// Top-level all-time open/user counts: hot path, slow to compute. Cached
// lazily on read (pipelined MGET on every app list/read; misses query the
// analytics source once and backfill) and left to autoexpire — these counts
// tolerate being slightly stale, so there's no background refresh.
const STATS_CACHE_TTL_SECONDS = 30 * 60;
// `app-` + a UUID. ClickHouse's `app_opens.app_uid` is FixedString(40) and
// fails the whole query on a longer value.
const APP_UID_MAX_BYTES = 40;
// ClickHouse caps the size of one query parameter, and the uid list is one.
const CLICKHOUSE_UIDS_PER_QUERY = 1000;

// Period helpers for detailed/grouped stats. Ported from v1
// AppInformationService — queries go straight to ClickHouse/MySQL on demand
// (no cache) since they're UI-driven and rarely repeated with identical args.
// Weeks are ISO 8601 weeks (Monday first, numbered within the ISO year) in
// every engine, to match the keys `#isoWeekKey` generates.
const MYSQL_DATE_FORMATS = {
    hour: '%Y-%m-%d %H:00:00',
    day: '%Y-%m-%d',
    week: '%x-%v',
    month: '%Y-%m',
    year: '%Y',
};
const SQLITE_DATE_FORMATS = { ...MYSQL_DATE_FORMATS, week: '%G-%V' };
const CLICKHOUSE_GROUP_BY_FORMATS = {
    hour: 'toStartOfHour(fromUnixTimestamp(ts))',
    day: 'toStartOfDay(fromUnixTimestamp(ts))',
    week: 'toStartOfWeek(fromUnixTimestamp(ts), 1)',
    month: 'toStartOfMonth(fromUnixTimestamp(ts))',
    year: 'toStartOfYear(fromUnixTimestamp(ts))',
};
const STATS_PERIODS = new Set([
    'today',
    'yesterday',
    '7d',
    '30d',
    'this_week',
    'last_week',
    'this_month',
    'last_month',
    'this_year',
    'last_year',
    '12m',
    'all',
]);
// Names the published docs use for three of the periods above.
const STATS_PERIOD_ALIASES = {
    month_to_date: 'this_month',
    year_to_date: 'this_year',
    last_12_months: '12m',
};
// Most buckets one grouped stats answer may hold.
const MAX_STATS_BUCKETS = 10_000;

// Columns that may not be set through `create` / `update` from user input
// or from any patch map forwarded into the store. Defence-in-depth against
// future callers (admin routes, extensions, new REST endpoints) that might
// forward `req.body` straight to `update`: the driver's #validateInput is
// an allow-list upstream, but the store is the last line before SQL.
//
// Categories:
//   - identity: `id`, `uid`
//   - system timestamps / admin review: `timestamp`, `last_review`
//   - admin-only flags: `approved_for_*`, `godmode`
//   - ownership: `owner_user_id`, `app_owner` — set via `create`'s second
//     argument, never from a patch map. Re-assigning via update would
//     hand an app to another user.
//   - access gates: `protected`, `is_private` — flipping these silently
//     bypasses #canReadApp / leaks a private app's index_url via
//     #toClient. If an admin flow ever needs to toggle these it must
//     call a purpose-built method, not a generic patch.
//
// `index_url` is intentionally NOT here — it's legitimately user-editable
// (the whole point of updating an app). XSS-unsafe schemes are rejected
// upstream by validateUrl's scheme allow-list.
const READ_ONLY_COLUMNS = new Set([
    'id',
    'uid',
    'timestamp',
    'last_review',
    'approved_for_listing',
    'approved_for_opening_items',
    'approved_for_incentive_program',
    'godmode',
    'owner_user_id',
    'app_owner',
    'protected',
    'is_private',
    // Derived on read, not columns.
    'created_by_app',
    'filetype_associations',
]);
// The read-only columns an admin flow sets, through `setAdminFields`.
const ADMIN_FLAG_COLUMNS = new Set([
    'approved_for_listing',
    'approved_for_opening_items',
    'approved_for_incentive_program',
]);
const COLUMN_NAME = /^[a-z_][a-z0-9_]*$/;
// Unique-key columns `#getManyByProperty` may build an IN-list against.
const BATCH_LOOKUP_COLUMNS = new Set(['id', 'uid', 'name']);

// `uid` is a latin1 column: a value it cannot hold matches no app, and would
// fail the statement at MySQL.
const isStorableUid = (uid) =>
    typeof uid === 'string' && fitsCharset(uid, 'latin1');

const APP_BOOLEAN_COLUMNS = new Set([
    'godmode',
    'maximize_on_start',
    'approved_for_listing',
    'approved_for_opening_items',
    'approved_for_incentive_program',
    'background',
    'protected',
    'is_private',
    'feedback_enabled',
]);
// What a new row holds in each column its INSERT leaves to the schema. A new
// `apps` column belongs here too; the create tests compare against the table.
const APP_COLUMN_DEFAULTS = {
    owner_user_id: null,
    icon: null,
    description: null,
    godmode: false,
    maximize_on_start: false,
    approved_for_listing: false,
    approved_for_opening_items: false,
    approved_for_incentive_program: false,
    last_review: null,
    tags: null,
    app_owner: null,
    background: false,
    metadata: null,
    protected: false,
    is_private: false,
    feedback_enabled: false,
};

export class AppStore extends PuterStore {
    /** @type {import('../types').RowCache<any>} */
    #cache = this.rowCache({
        prefix: CACHE_KEY_PREFIX,
        props: APP_ID_PROPERTIES,
        ttlSeconds: CACHE_TTL_SECONDS,
        revive: (app) => this.#normalizeRow(app),
    });

    // -- Reads --------------------------------------------------------

    /**
     * `primary` reads past the cache and replica, for a caller that must not
     * act on their miss; the row it finds is cached.
     *
     * @param {string} uid
     * @param {{ primary?: boolean }} [options]
     */
    async getByUid(uid, { primary = false } = {}) {
        return this.#getByProperty('uid', uid, { primary });
    }
    async getById(id) {
        return this.#getByProperty('id', id);
    }
    async getByName(name) {
        return this.#getByProperty('name', name);
    }

    /**
     * Batched `getByName`, keyed by the requested names: a name the collation
     * matched case-insensitively and a recent old name both resolve.
     */
    async getByNames(names) {
        const requested = [
            ...new Set(
                (Array.isArray(names) ? names : []).filter(
                    (name) => typeof name === 'string' && name.length > 0,
                ),
            ),
        ];
        const live = new Map(
            [...(await this.#getManyByProperty('name', requested))].map(
                ([name, app]) => [String(name).toLowerCase(), app],
            ),
        );
        const missing = requested.filter(
            (name) => !live.has(name.toLowerCase()),
        );
        const renamed =
            missing.length > 0
                ? await this.#resolveByOldNames(missing)
                : new Map();

        const result = new Map();
        for (const name of requested) {
            const key = name.toLowerCase();
            const app = live.get(key) ?? renamed.get(key);
            if (app) result.set(name, app);
        }
        return result;
    }

    /** Batched `#resolveByOldName`, keyed by lowercased old name. */
    async #resolveByOldNames(names) {
        const result = new Map();
        for (const batch of chunk(names, BULK_QUERY_CHUNK_SIZE)) {
            const rows = await this.clients.db.read(
                `SELECT a.*, ${this.#createdEpochColumn('a.')}, o.\`name\` AS \`old_name\`
                 FROM \`apps\` AS a
                 INNER JOIN \`old_app_names\` AS o ON o.\`app_uid\` = a.\`uid\`
                 WHERE o.\`name\` IN (${batch.map(() => '?').join(', ')})
                   AND o.\`timestamp\` >= ${this.#oldNameCutoffClause()}
                 ORDER BY o.\`timestamp\` DESC`,
                batch,
            );
            for (const { old_name: oldName, ...row } of rows) {
                const key = String(oldName).toLowerCase();
                // Newest redirect wins, as in `#resolveByOldName`.
                if (!result.has(key)) result.set(key, this.#normalizeRow(row));
            }
        }
        return result;
    }

    /**
     * Cache-free existence check by uid against the primary. Called by
     * extensions.
     */
    async uidExistsOnPrimary(uid) {
        if (!uid || !isStorableUid(uid)) return false;
        const rows = await this.clients.db.pread(
            'SELECT `id` FROM `apps` WHERE `uid` = ? LIMIT 1',
            [uid],
        );
        return rows.length > 0;
    }

    /** Cache-free existence check against the primary. */
    async existsOnPrimary(appId) {
        if (appId === undefined || appId === null) return false;
        const rows = await this.clients.db.pread(
            'SELECT `id` FROM `apps` WHERE `id` = ? LIMIT 1',
            [appId],
        );
        return rows.length > 0;
    }

    /**
     * Batched lookup by id. Use this in place of `Promise.all(ids.map(
     * getById))` to avoid one connection per row on large id sets.
     *
     * Missing ids (no DB row) are simply absent from the returned map.
     */
    async getByIds(ids) {
        return this.#getManyByProperty('id', ids);
    }

    /**
     * Batched lookup by uid — the uid-keyed twin of `getByIds`, for callers
     * that hold uids (recent-opens lists, launch metadata).
     *
     * Missing uids (no DB row) are simply absent from the returned map.
     */
    async getByUids(uids) {
        return this.#getManyByProperty('uid', uids);
    }

    /**
     * Shared engine behind `getByIds` / `getByUids`: a pipelined cache read,
     * then one `SELECT … WHERE <prop> IN (…)` per chunk of misses. The returned
     * map is keyed by `prop`'s value.
     */
    async #getManyByProperty(prop, values) {
        // `prop` is interpolated into SQL, so it may only ever be one of the
        // unique-key columns this store owns — never caller-supplied.
        if (!BATCH_LOOKUP_COLUMNS.has(prop)) {
            throw new Error(`AppStore: unsupported batch lookup key ${prop}`);
        }
        // Same rule as `#getByProperty`: only `id` takes a number.
        const present = (Array.isArray(values) ? values : []).filter(
            (value) =>
                (typeof value === 'string' &&
                    (prop !== 'uid' || isStorableUid(value))) ||
                (prop === 'id' && typeof value === 'number'),
        );
        return this.#cache.getMany(prop, present, async (missing, primary) => {
            const apps = [];
            for (const batch of chunk(missing, BULK_QUERY_CHUNK_SIZE)) {
                const placeholders = batch.map(() => '?').join(', ');
                const sql = `SELECT *, ${this.#createdEpochColumn()} FROM \`apps\` WHERE \`${prop}\` IN (${placeholders})`;
                const rows = primary
                    ? await this.clients.db.pread(sql, batch)
                    : await this.clients.db.read(sql, batch);
                const loaded = rows
                    .map((row) => this.#normalizeRow(row))
                    .filter(Boolean);
                apps.push(...(await this.#withFiletypes(loaded, { primary })));
            }
            return apps;
        });
    }

    async existsByName(name) {
        if (typeof name !== 'string') return false;
        const rows = await this.clients.db.read(
            'SELECT `id` FROM `apps` WHERE `name` = ? LIMIT 1',
            [name],
        );
        return rows.length > 0;
    }

    /**
     * A godmode app other than `excludeAppId` loading from `host`. Godmode apps
     * run with the desktop's authority, so their origin is theirs alone.
     */
    async findGodmodeOnHost(host, { excludeAppId } = {}) {
        const params = [];
        const clauses = [];
        for (const scheme of ['https', 'http']) {
            clauses.push("`index_url` = ? OR `index_url` LIKE ? ESCAPE '!'");
            params.push(
                `${scheme}://${host}`,
                `${escapeLike(`${scheme}://${host}`)}/%`,
            );
        }
        let sql = `SELECT \`id\`, \`uid\` FROM \`apps\` WHERE \`godmode\` = 1 AND (${clauses.join(' OR ')})`;
        if (Number.isInteger(excludeAppId) && excludeAppId > 0) {
            sql += ' AND `id` != ?';
            params.push(excludeAppId);
        }
        const rows = await this.clients.db.read(`${sql} LIMIT 1`, params);
        return rows[0] ?? null;
    }

    /**
     * Find the oldest app whose `index_url` matches one of `candidates`. Used
     * by the driver to detect duplicate puter-hosted index_url rows
     * (origin-bootstrap apps + same-owner duplicates) so they can be merged on
     * `create` / `update`. Returns the minimal row shape needed by the merge
     * path; falsy when nothing matches.
     */
    async findByIndexUrlCandidates(candidates, { excludeAppId } = {}) {
        if (!Array.isArray(candidates) || candidates.length === 0) return null;
        const { predicate, params } = this.#indexUrlMatch(candidates);
        let sql = `SELECT \`id\`, \`uid\`, \`owner_user_id\`, \`index_url\` FROM \`apps\` WHERE ${predicate}`;
        if (Number.isInteger(excludeAppId) && excludeAppId > 0) {
            sql += ' AND `id` != ?';
            params.push(excludeAppId);
        }
        sql += ' ORDER BY `timestamp` ASC, `id` ASC LIMIT 1';
        const rows = await this.clients.db.read(sql, params);
        return rows[0] ?? null;
    }

    /**
     * Every app whose `index_url` matches one of `candidates`, with the owner
     * and the app that built it. Used by the subdomain driver to decide who may
     * re-create a hosted name that apps still point at, and to derive a
     * subdomain row's associated app.
     */
    async listByIndexUrlCandidates(candidates) {
        const uniqueCandidates = [
            ...new Set(
                (Array.isArray(candidates) ? candidates : []).filter(
                    (c) => typeof c === 'string' && c.length > 0,
                ),
            ),
        ];
        if (uniqueCandidates.length === 0) return [];

        const rowsById = new Map();
        const chunkSize = uniqueCandidates.some((url) => url.includes('xn--'))
            ? INDEX_URL_CHUNK_SIZE / 2
            : INDEX_URL_CHUNK_SIZE;
        for (const batch of chunk(uniqueCandidates, chunkSize)) {
            const { predicate, params } = this.#indexUrlMatch(batch);
            const rows = await this.clients.db.read(
                `SELECT \`id\`, \`uid\`, \`owner_user_id\`, \`app_owner\`, \`index_url\` FROM \`apps\` WHERE ${predicate}`,
                params,
            );
            for (const row of rows) rowsById.set(row.id, row);
        }
        return [...rowsById.values()];
    }

    /**
     * Canonical app uid among rows matching `candidates`: private first, then
     * oldest.
     */
    async findCanonicalUidByIndexUrlCandidates(candidates) {
        const uniqueCandidates = [
            ...new Set(
                (Array.isArray(candidates) ? candidates : []).filter(
                    (c) => typeof c === 'string' && c.length > 0,
                ),
            ),
        ];
        if (uniqueCandidates.length === 0) return null;

        const { predicate, params } = this.#indexUrlMatch(uniqueCandidates);
        const rows = await this.clients.db.read(
            `SELECT \`uid\` FROM \`apps\` WHERE ${predicate} ` +
                `ORDER BY CASE WHEN \`is_private\` = ${this.clients.db.booleanLiteral(true)} THEN 0 ELSE 1 END, \`id\` ASC LIMIT 1`,
            params,
        );
        const uid = rows[0]?.uid;
        return typeof uid === 'string' && uid ? uid : null;
    }

    /**
     * `ownerUserId`'s apps whose `index_url` is one of `candidates`, private
     * first, then by id. At most two, so a caller can tell an ambiguous match;
     * only the columns the hosted-site gate reads.
     *
     * @param {number} ownerUserId
     * @param {string[]} candidates
     * @returns {Promise<
     *     {
     *         id: number;
     *         uid: string;
     *         name: string;
     *         title: string;
     *         is_private: number | boolean | null;
     *         owner_user_id: number;
     *         index_url: string;
     *     }[]
     * >}
     */
    async listOwnedByIndexUrlCandidates(ownerUserId, candidates) {
        if (!Array.isArray(candidates) || candidates.length === 0) return [];
        const candidateHash = createHash('sha256')
            .update(JSON.stringify([...new Set(candidates)].sort()))
            .digest('base64url');
        const entryKey = `${HOSTED_APP_CACHE_KEY_PREFIX}:${ownerUserId}:${candidateHash}`;
        const generationKey = this.#listGenerationKey(ownerUserId);
        const changedKey = this.#listChangedKey(ownerUserId);

        let generation = null;
        let changed = false;
        try {
            const results =
                (await this.clients.redis
                    .pipeline()
                    .get(generationKey)
                    .exists(changedKey)
                    .get(entryKey)
                    .exec()) ?? [];
            const currentGeneration = results[0]?.[1];
            generation =
                typeof currentGeneration === 'string'
                    ? currentGeneration
                    : null;
            changed = Number(results[1]?.[1]) > 0;
            const raw = results[2]?.[1];
            if (!changed && generation && typeof raw === 'string') {
                const cached = JSON.parse(raw);
                if (
                    cached?.generation === generation &&
                    Array.isArray(cached.rows)
                ) {
                    return cached.rows;
                }
            }
        } catch {
            // Fall through to the database.
        }
        // Read before the query, so a write landing during it orphans the entry.
        if (!changed && !generation) {
            generation = await this.#listGeneration(ownerUserId);
        }

        const isPrivate = `\`is_private\` = ${this.clients.db.booleanLiteral(true)}`;
        const { predicate, params } = this.#indexUrlMatch(candidates);
        const sql =
            'SELECT `id`, `uid`, `name`, `title`, `is_private`, `owner_user_id`, `index_url` ' +
            'FROM `apps` WHERE `owner_user_id` = ? ' +
            `AND ${predicate} ` +
            `ORDER BY CASE WHEN ${isPrivate} THEN 0 ELSE 1 END, \`id\` LIMIT 2`;
        // Changed moments ago: the replica may not have it yet.
        const rows = changed
            ? await this.clients.db.pread(sql, [ownerUserId, ...params])
            : await this.clients.db.read(sql, [ownerUserId, ...params]);
        if (!changed && generation) {
            void this.#writeHostedAppCache(entryKey, changedKey, {
                generation,
                rows,
            });
        }
        return rows;
    }

    /** Caches a hosted-app lookup unless the owner's apps changed meanwhile. */
    async #writeHostedAppCache(entryKey, changedKey, value) {
        try {
            await this.clients.redis.set(
                entryKey,
                JSON.stringify(value),
                'EX',
                HOSTED_APP_CACHE_TTL_SECONDS,
            );
            if (await this.clients.redis.exists(changedKey)) {
                await this.clients.redis.del(entryKey);
            }
        } catch {
            // The next read fills it.
        }
    }

    /**
     * Set for a replica's lag after a write to the scope's apps: read the
     * primary and cache nothing.
     */
    #listChangedKey(scope) {
        return `${HOSTED_APP_CACHE_KEY_PREFIX}:changed:${scope}${CACHE_TOMBSTONE_SUFFIX}`;
    }

    /**
     * One row per distinct `index_url` in `candidates` with its lowest private
     * id (`private_id`, null if none) and lowest id (`min_id`). An external
     * index_url can be shared by thousands of apps, so batch callers pick
     * canonical winners from these instead of every matching row.
     */
    async listIndexUrlWinners(candidates) {
        const uniqueCandidates = [
            ...new Set(
                (Array.isArray(candidates) ? candidates : []).filter(
                    (c) => typeof c === 'string' && c.length > 0,
                ),
            ),
        ];
        if (uniqueCandidates.length === 0) return [];

        const winnersByIndexUrl = new Map();
        const chunkSize = uniqueCandidates.some((url) => url.includes('xn--'))
            ? INDEX_URL_CHUNK_SIZE / 2
            : INDEX_URL_CHUNK_SIZE;
        for (const batch of chunk(uniqueCandidates, chunkSize)) {
            const { predicate, params } = this.#indexUrlMatch(batch);
            const rows = await this.clients.db.read(
                `SELECT ${this.#exactIndexUrlColumn()} AS index_url, ` +
                    `MIN(CASE WHEN \`is_private\` = ${this.clients.db.booleanLiteral(true)} THEN \`id\` END) AS private_id, ` +
                    `MIN(\`id\`) AS min_id ` +
                    `FROM \`apps\` WHERE ${predicate} GROUP BY ${this.#exactIndexUrlColumn()}`,
                params,
            );
            // Deduped candidates land in one chunk each, so groups never span chunks.
            for (const row of rows) {
                if (typeof row.index_url === 'string') {
                    winnersByIndexUrl.set(row.index_url, row);
                }
            }
        }
        return [...winnersByIndexUrl.values()];
    }

    /**
     * Set `owner_user_id` on an app row only if it has no current owner. Used
     * by the merge path to claim ownership of an origin-bootstrap app row
     * (auto-created with no owner) before merging into it. Returns true iff the
     * row was modified.
     */
    async claimOwnership(appId, userId) {
        if (!Number.isInteger(appId) || appId <= 0) return false;
        if (!Number.isInteger(userId) || userId <= 0) return false;
        const result = await this.clients.db.write(
            'UPDATE `apps` SET `owner_user_id` = ? WHERE `id` = ? AND `owner_user_id` IS NULL',
            [userId, appId],
        );
        const affected = result.anyRowsAffected;
        if (affected) {
            // Invalidating needs the uid and name; only the id is known. Not
            // `getById`: on a cache miss it would cache the replica's
            // pre-claim row.
            const fresh = await this.#readFromDb('id', appId, {
                primary: true,
            });
            if (fresh) {
                await this.#invalidateWritten(fresh);
            }
        }
        return affected;
    }

    /**
     * Sets admin-only columns `update` refuses: the approval flags, and
     * `last_review` from unix seconds. With `guard`, writes only when a flag in
     * `patch` differs (an unset flag reads as false). Returns the row as
     * written, or null when nothing was.
     *
     * @param {number} appId
     * @param {{
     *     approved_for_listing?: boolean;
     *     approved_for_opening_items?: boolean;
     *     approved_for_incentive_program?: boolean;
     *     last_review?: number;
     * }} patch
     * @param {{ guard?: boolean }} [options]
     * @returns {Promise<object | null>}
     */
    async setAdminFields(appId, patch, { guard = false } = {}) {
        const db = this.clients.db;
        const sets = [];
        const params = [];
        const differs = [];
        for (const [column, value] of Object.entries(patch)) {
            if (value === undefined) continue;
            if (column === 'last_review' && Number.isFinite(value)) {
                sets.push(`\`last_review\` = ${db.timestampFromUnixSql()}`);
                params.push(value);
                continue;
            }
            if (!ADMIN_FLAG_COLUMNS.has(column) || typeof value !== 'boolean') {
                throw new Error(`setAdminFields: invalid ${column}`);
            }
            sets.push(`\`${column}\` = ${db.booleanLiteral(value)}`);
            differs.push(
                value
                    ? `(\`${column}\` IS NULL OR \`${column}\` = ${db.booleanLiteral(false)})`
                    : `\`${column}\` = ${db.booleanLiteral(true)}`,
            );
        }
        if (sets.length === 0) return null;
        const where =
            guard && differs.length ? ` AND (${differs.join(' OR ')})` : '';
        const result = await db.write(
            `UPDATE \`apps\` SET ${sets.join(', ')} WHERE \`id\` = ?${where}`,
            [...params, appId],
        );
        if (!result.anyRowsAffected) return null;
        return this.invalidateWrittenById(appId);
    }

    /**
     * List apps with optional filters. Returns raw normalised rows — the driver
     * is responsible for permission filtering + icon URL resolution when
     * serving to clients.
     *
     * @param {object} filters
     * @param {number} [filters.ownerUserId] — only apps owned by this user
     * @param {number} [filters.appOwner] — only apps created by another app
     * @param {string} [filters.name] — exact name match
     * @param {number} [filters.afterId] — only apps with a greater `id`
     * @param {number} [filters.limit=500] Default is `500`
     */
    async list(filters = {}) {
        const where = [];
        const params = [];

        if (filters.ownerUserId !== undefined) {
            where.push('`owner_user_id` = ?');
            params.push(filters.ownerUserId);
        }
        if (filters.appOwner !== undefined) {
            where.push('`app_owner` = ?');
            params.push(filters.appOwner);
        }
        if (filters.name !== undefined) {
            where.push('`name` = ?');
            params.push(filters.name);
        }
        if (filters.afterId !== undefined && filters.afterId !== null) {
            where.push('`id` > ?');
            params.push(filters.afterId);
        }

        const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const limit = filters.limit ?? 500;
        const offset = filters.offset ?? 0;
        const { generation, changed } = await this.#listState(
            filters.ownerUserId,
        );
        const cacheKey =
            generation &&
            `${LIST_CACHE_KEY_PREFIX}:${generation}:${JSON.stringify([
                whereClause,
                params,
                limit,
                offset,
            ])}`;

        try {
            const cached = cacheKey && (await this.clients.redis.get(cacheKey));
            if (cached) {
                const parsed = JSON.parse(cached);
                if (Array.isArray(parsed)) {
                    return parsed.map((r) => this.#normalizeRow(r));
                }
            }
        } catch {
            // Fall through to DB on any cache failure.
        }

        let sql = `SELECT *, ${this.#createdEpochColumn()} FROM \`apps\` ${whereClause} ORDER BY \`id\` ASC LIMIT ?`;
        const sqlParams = [...params, limit];
        if (offset > 0) {
            sql += ' OFFSET ?';
            sqlParams.push(offset);
        }
        // Changed moments ago: the replica may not have it yet.
        const rows = changed
            ? await this.clients.db.pread(sql, sqlParams)
            : await this.clients.db.read(sql, sqlParams);
        const apps = rows.map((r) => this.#normalizeRow(r));

        if (cacheKey) void this.#writeListCache(cacheKey, apps);
        return apps;
    }

    /** Count apps matching the same equality filters as `list`. */
    async count(filters = {}) {
        const where = [];
        const params = [];

        if (filters.ownerUserId !== undefined) {
            where.push('`owner_user_id` = ?');
            params.push(filters.ownerUserId);
        }
        if (filters.appOwner !== undefined) {
            where.push('`app_owner` = ?');
            params.push(filters.appOwner);
        }

        const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const rows = await this.clients.db.read(
            `SELECT COUNT(*) AS n FROM \`apps\` ${whereClause}`,
            params,
        );
        return Number(rows[0]?.n ?? 0);
    }

    /** App bindings owned by this user beneath an app, including the root. */
    async listOwnedDescendantUids(userId, appUid) {
        if (!isStorableUid(appUid)) return [];
        const rows = await this.clients.db.pread(
            'WITH RECURSIVE appTree AS (' +
                'SELECT `id`, `uid` FROM `apps` WHERE `uid` = ? ' +
                'UNION SELECT child.`id`, child.`uid` FROM `apps` child ' +
                'JOIN appTree parent ON child.`app_owner` = parent.`id` ' +
                'WHERE child.`owner_user_id` = ?) SELECT `uid` FROM appTree',
            [appUid, userId],
        );
        return rows.map((row) => String(row.uid));
    }

    // -- Writes -------------------------------------------------------

    /**
     * Create a new app row.
     *
     * `fields` is the post-validation column map from the driver. `ownerUserId`
     * and `appOwner` come in as a separate arg rather than living on `fields`
     * so user-derived patches can never fake ownership — the store's
     * READ_ONLY_COLUMNS filter would strip them from `fields` anyway; putting
     * them here makes the privileged contract obvious at the call site.
     *
     * Returns the created app row.
     */
    async create(
        fields,
        /** @type {{ ownerUserId?: number; appOwner?: number }} */
        { ownerUserId, appOwner = null } = {},
    ) {
        if (typeof ownerUserId !== 'number') {
            throw new Error('AppStore.create requires a numeric ownerUserId');
        }

        const uid = `app-${uuidv4()}`;
        const allowed = this.#filterEditable(fields);
        allowed.owner_user_id = ownerUserId;
        let createdByApp = null;
        if (appOwner !== null && appOwner !== undefined) {
            allowed.app_owner = appOwner;
            createdByApp = (await this.getById(appOwner))?.uid ?? appOwner;
        }
        if (createdByApp !== null || allowed.metadata !== undefined) {
            allowed.metadata = this.#withCreatedByApp(
                allowed.metadata ?? null,
                createdByApp,
            );
        }

        const written = { uid, ...allowed };
        const createdAt = Math.floor(Date.now() / 1000);
        const { sql, values } = this.#insertStatement(written, createdAt);
        const result = await this.clients.db.write(sql, values);
        const insertId = result?.insertId;
        if (!insertId)
            throw new Error('Failed to create app — no insertId returned');

        // A reused name retires its predecessor's tombstone.
        await this.clearCacheTombstones(
            this.#cacheKeysForApp({ id: insertId, uid, name: allowed.name }),
        );
        const fresh = await this.#createdApp(
            Number(insertId),
            written,
            createdAt,
        );
        if (fresh?.name) {
            await this.#clearOldAppNamesForName(fresh.name);
        }
        await this.#invalidateListCachesForApps([fresh]);
        return fresh;
    }

    /**
     * Create an origin-bootstrap app row for `origin` with the deterministic
     * `uid` (UUIDv5 of origin). `ownerUserId` is a privileged arg (same
     * contract as `create`) — callers pass the hosted-subdomain owner so the
     * site owner is the app's creator from the first minted token. Without one
     * the row stays unclaimed until a developer registers an app for the same
     * origin and AppDriver's merge path takes ownership. Marker shape (`name
     * === uid && title === uid` + description prefix) is what
     * `isOriginBootstrapApp` (util/appView) checks.
     */
    async createFromOrigin(
        uid,
        origin,
        /** @type {{ ownerUserId?: number | null }} */
        { ownerUserId = null } = {},
    ) {
        // Bootstrap apps persist `origin` straight into `index_url`, which is
        // later loaded as `iframe.src`. Enforce the same scheme allow-list
        // as the AppDriver create/update path so a caller-supplied
        // `javascript:`/`data:`/`file:` origin can never become a stored,
        // launchable code-execution vector.
        validateUrl(origin, {
            key: 'origin',
            protocols: WEB_AND_EXTENSION_PROTOCOLS,
        });

        const fields = {
            name: uid,
            title: uid,
            description: `App created from origin ${origin}`,
            index_url: origin,
            owner_user_id:
                Number.isInteger(ownerUserId) && ownerUserId > 0
                    ? ownerUserId
                    : null,
        };

        const written = { uid, ...fields };
        const createdAt = Math.floor(Date.now() / 1000);
        const { sql, values } = this.#insertStatement(written, createdAt);

        let result;
        try {
            result = await this.clients.db.write(sql, values);
        } catch (error) {
            if (!isUniqueViolation(error)) throw error;
            // Lost a check-then-insert race: `uid` is deterministic
            // (UUIDv5 of origin), so a concurrent request for the same
            // origin already created the row. Read it from the primary —
            // the replica may not have it yet, which is exactly the lag
            // that let both callers past the existence check.
            const rows = await this.clients.db.pread(
                `SELECT *, ${this.#createdEpochColumn()} FROM \`apps\` WHERE \`uid\` = ? LIMIT 1`,
                [uid],
            );
            if (rows.length === 0) throw error;
            const app = this.#normalizeRow(rows[0]);
            await this.#writeCache(app);
            return app;
        }
        const insertId = result?.insertId;
        if (!insertId)
            throw new Error(
                'Failed to create origin-bootstrap app — no insertId returned',
            );

        // Deterministic uid: this is the re-bootstrap of a deleted app.
        await this.clearCacheTombstones(
            this.#cacheKeysForApp({ id: insertId, uid, name: fields.name }),
        );
        const fresh = await this.#createdApp(
            Number(insertId),
            written,
            createdAt,
        );
        await this.#invalidateListCachesForApps([fresh]);
        return fresh;
    }

    /** Updates the row and invalidates its cache locally and on peers. */
    async update(appId, patch) {
        const allowed = this.#filterEditable(patch);
        const keys = Object.keys(allowed);
        if (keys.length === 0) return this.getById(appId);

        const before = await this.#readFromDb('id', appId, { primary: true });
        if (allowed.metadata !== undefined) {
            allowed.metadata = this.#withCreatedByApp(
                allowed.metadata,
                before?.created_by_app ?? null,
            );
        }
        const setClause = keys.map((k) => `\`${k}\` = ?`).join(', ');
        const values = keys.map((k) => allowed[k]);

        await this.clients.db.write(
            `UPDATE \`apps\` SET ${setClause} WHERE \`id\` = ?`,
            [...values, appId],
        );

        const renamed =
            before &&
            typeof allowed.name === 'string' &&
            allowed.name !== before.name;
        if (renamed) {
            await Promise.all([
                this.#recordOldAppName(before.uid, before.name),
                // The new name now belongs to `appId`, so any redirect that
                // used to point to a different app for that name is no
                // longer accurate — drop it. Also covers the reclaim case
                // where this same app's earlier (uid, newName) row would
                // otherwise linger as a self-redirect.
                this.#clearOldAppNamesForName(allowed.name),
            ]);
        }

        // Read back persisted values instead of merging a pre-update snapshot.
        const fresh = await this.#readFromDb('id', appId, { primary: true });
        await this.#invalidateListCachesForApps([before, fresh]);
        await this.tombstoneCacheKeys([
            ...new Set(
                [before, fresh]
                    .filter(Boolean)
                    .flatMap((app) => this.#cacheKeysForApp(app)),
            ),
        ]);
        if (renamed) {
            // Drop any stale `apps:name:<old>` cache so the next
            // getByName(old) goes through the redirect path with fresh
            // data instead of returning a copy of the app under its old
            // name.
            await this.publishCacheKeys({
                keys: [this.#cache.key('name', before.name)],
                broadcast: true,
            });
        }
        return fresh;
    }

    /**
     * Point an app's icon at `iconUrl` if it still holds an inline data URL; an
     * icon set since is left alone.
     */
    async replaceDataUrlIcon(uid, iconUrl) {
        const result = await this.clients.db.write(
            "UPDATE `apps` SET `icon` = ? WHERE `uid` = ? AND `icon` LIKE 'data:%'",
            [iconUrl, uid],
        );
        if (!result.anyRowsAffected) return;
        const app =
            (await this.#cache.read(this.#cache.key('uid', uid))) ??
            (await this.#readFromDb('uid', uid, { primary: true }));
        if (app) await this.#invalidateWritten(app);
    }

    /**
     * Record `oldName` as a redirect to the app identified by `appUid`. The
     * (app_uid, name) tuple is unique in `old_app_names`, so the upsert
     * refreshes the timestamp when the same app re-records the same previous
     * name (which happens whenever a user renames back and forth) — that resets
     * the TTL clock so the redirect stays live for another
     * {@link OLD_APP_NAME_TTL_MONTHS} months.
     */
    async #recordOldAppName(appUid, oldName) {
        if (!appUid || typeof oldName !== 'string' || oldName.length === 0) {
            return;
        }
        const upsertClause = this.clients.db.case({
            mysql: 'ON DUPLICATE KEY UPDATE `timestamp` = CURRENT_TIMESTAMP',
            otherwise:
                'ON CONFLICT(`app_uid`, `name`) DO UPDATE SET `timestamp` = CURRENT_TIMESTAMP',
        });
        // The prune can't reach the row just written: its timestamp is now.
        await Promise.all([
            this.clients.db.write(
                `INSERT INTO \`old_app_names\` (\`app_uid\`, \`name\`) VALUES (?, ?) ${upsertClause}`,
                [appUid, oldName],
            ),
            // Reads only filter expired redirects, so this is where they're
            // pruned.
            this.clients.db.write(
                `DELETE FROM \`old_app_names\` WHERE \`app_uid\` = ? AND \`timestamp\` < ${this.#oldNameCutoffClause()}`,
                [appUid],
            ),
        ]);
    }

    /**
     * Drop every `old_app_names` row for `name`. Called whenever a name is
     * freshly claimed in `apps` (create or rename-into) so the authoritative
     * live row isn't shadowed by a stale redirect that pointed `name` at some
     * prior owner.
     */
    async #clearOldAppNamesForName(name) {
        if (typeof name !== 'string' || name.length === 0) return;
        await this.clients.db.write(
            'DELETE FROM `old_app_names` WHERE `name` = ?',
            [name],
        );
    }

    /**
     * Delete an app row. Also deletes its filetype associations, records its
     * uid and owner in `deleted_apps`, and invalidates cache, its own and that
     * of the sites and workers that cascade away with it.
     */
    async delete(appId) {
        if (typeof appId !== 'number') return false;
        // The primary's row, so the keys tombstoned below are the current ones.
        const [app, sites] = await Promise.all([
            this.#readFromDb('id', appId, { primary: true }),
            this.stores.subdomain.listAppCascade({ appId }),
        ]);
        if (!app) return false;

        const owner = app.owner_user_id ?? null;
        // One transaction: a failure leaves the app whole, and no deletion goes
        // unrecorded.
        await this.clients.db.batchWrite([
            {
                statement: `INSERT INTO \`deleted_apps\` (\`uid\`, \`owner_user_id\`) VALUES (?, ?) ${this.#deletedAppsUpsert()}`,
                values: [app.uid, owner, owner],
            },
            {
                statement:
                    'DELETE FROM `app_filetype_association` WHERE `app_id` = ?',
                values: [appId],
            },
            {
                statement: 'DELETE FROM `apps` WHERE `id` = ?',
                values: [appId],
            },
        ]);
        // Tombstone, so a lagging replica can't cache the row back for a day.
        await this.markDeleted(app);
        await this.stores.subdomain.forgetCascadeDeleted(sites);
        return true;
    }

    /**
     * Record every app `userId` owns in `deleted_apps`, as {@link delete} does.
     * Call before deleting the user: the `apps` rows go with it by FK cascade.
     */
    async recordDeletedForOwner(userId) {
        await this.clients.db.write(
            `INSERT INTO \`deleted_apps\` (\`uid\`, \`owner_user_id\`) SELECT \`uid\`, \`owner_user_id\` FROM \`apps\` WHERE \`owner_user_id\` = ? ${this.#deletedAppsUpsert()}`,
            [userId, userId],
        );
    }

    /**
     * Owner each of `uids` had when its app was deleted (null if it had none).
     * Uids that never belonged to a deleted app are absent.
     *
     * @param {string[]} uids
     * @returns {Promise<Map<string, number | null>>}
     */
    async getDeletedOwnersByUids(uids) {
        const unique = [...new Set(uids)];
        const out = new Map();
        for (const batch of chunk(unique, BULK_QUERY_CHUNK_SIZE)) {
            const rows = await this.clients.db.read(
                `SELECT \`uid\`, \`owner_user_id\` FROM \`deleted_apps\` WHERE \`uid\` IN (${batch.map(() => '?').join(', ')})`,
                batch,
            );
            for (const row of rows) {
                const owner = Number(row.owner_user_id);
                out.set(
                    String(row.uid),
                    row.owner_user_id != null && owner > 0 ? owner : null,
                );
            }
        }
        return out;
    }

    #deletedAppsUpsert() {
        return this.clients.db.upsertClause(['uid'], ['owner_user_id']);
    }

    // -- Filetype associations ----------------------------------------

    /**
     * One query for many app ids, returns `Map<appId, string[]>` (every
     * requested id is present, with `[]` for apps that have no associations).
     */
    async getFiletypeAssociationsByIds(appIds) {
        return this.#readFiletypesByIds(appIds);
    }

    async #readFiletypesByIds(appIds, { primary = false } = {}) {
        const ids = Array.isArray(appIds)
            ? Array.from(
                  new Set(
                      appIds.filter((id) => id !== null && id !== undefined),
                  ),
              )
            : [];
        const out = new Map();
        for (const id of ids) out.set(id, []);
        if (ids.length === 0) return out;

        for (const batch of chunk(ids, BULK_QUERY_CHUNK_SIZE)) {
            const placeholders = batch.map(() => '?').join(',');
            const sql = `SELECT \`app_id\`, \`type\` FROM \`app_filetype_association\`
                 WHERE \`app_id\` IN (${placeholders})`;
            const rows = primary
                ? await this.clients.db.pread(sql, batch)
                : await this.clients.db.read(sql, batch);
            for (const row of rows) {
                const list = out.get(row.app_id);
                if (list) list.push(row.type);
            }
        }
        return out;
    }

    async getAppsByFiletype(extension) {
        // Cache-on-read: first request after a miss pays the join, subsequent
        // reads inside the TTL window hit redis. `setFiletypeAssociations`
        // invalidates the affected extension explicitly so changes show up
        // immediately.
        const ext = normalizeFiletype(extension);
        if (!ext) return [];
        const cacheKey = `${FILETYPE_CACHE_KEY_PREFIX}:${ext}`;
        try {
            const cached = await this.clients.redis.get(cacheKey);
            if (cached) {
                const parsed = JSON.parse(cached);
                if (Array.isArray(parsed)) return parsed;
            }
        } catch {
            // Fall through to DB on any cache failure.
        }

        // Rows written before writes were canonicalized may carry a leading
        // dot (`.docx`); match both forms so they work without a migration.
        // Ordered by registration: the list feeds "Open With" and, for
        // extensions without a built-in opener, which app opens by default.
        const rows = await this.clients.db.read(
            `SELECT a.*, ${this.#createdEpochColumn('a.')} FROM \`apps\` a
             INNER JOIN \`app_filetype_association\` fa ON fa.\`app_id\` = a.\`id\`
             WHERE fa.\`type\` IN (?, ?)
             ORDER BY fa.\`id\``,
            [ext, `.${ext}`],
        );
        // An app associated under both forms joins to two rows.
        const seenIds = new Set();
        const apps = [];
        for (const row of rows) {
            if (seenIds.has(row.id)) continue;
            seenIds.add(row.id);
            apps.push(this.#normalizeRow(row));
        }

        this.clients.redis
            .set(
                cacheKey,
                JSON.stringify(apps),
                'EX',
                FILETYPE_CACHE_TTL_SECONDS,
            )
            .catch(() => {
                // Best-effort cache write.
            });

        return apps;
    }

    async getRecentAppOpens(userId, { limit = 10 } = {}) {
        const rows = await this.clients.db.read(
            `SELECT DISTINCT \`app_uid\` FROM \`app_opens\`
             WHERE \`user_id\` = ?
             GROUP BY \`app_uid\`
             ORDER BY MAX(\`_id\`) DESC
             LIMIT ${limit}`,
            [userId],
        );
        return rows.map((r) => r.app_uid);
    }

    /**
     * Record that `userId` opened `appUid` at `ts` (seconds).
     *
     * @param {string} appUid
     * @param {number} userId
     * @param {number} ts
     * @returns {Promise<void>}
     */
    async recordOpen(appUid, userId, ts) {
        await this.clients.db.write(
            'INSERT INTO `app_opens` (`app_uid`, `user_id`, `ts`) VALUES (?, ?, ?)',
            [appUid, userId, ts],
        );
    }

    /**
     * When `userId` last opened an app, in unix seconds. `primary` skips the
     * replica, for a caller that must see an open recorded a moment ago.
     *
     * @param {number} userId
     * @param {{ primary?: boolean }} [options]
     * @returns {Promise<number | null>}
     */
    async getLatestOpenTs(userId, { primary = false } = {}) {
        const sql =
            'SELECT `ts` FROM `app_opens` WHERE `user_id` = ? ORDER BY `_id` DESC LIMIT 1';
        const rows = primary
            ? await this.clients.db.pread(sql, [userId])
            : await this.clients.db.read(sql, [userId]);
        return rows[0]?.ts == null ? null : Number(rows[0].ts);
    }

    /**
     * When `ownerUserId` last created an app, in unix seconds. `primary` as in
     * `getLatestOpenTs`.
     *
     * @param {number} ownerUserId
     * @param {{ primary?: boolean }} [options]
     * @returns {Promise<number | null>}
     */
    async getLatestCreatedTs(ownerUserId, { primary = false } = {}) {
        const sql = `SELECT ${this.clients.db.unixSecondsSql('MAX(`timestamp`)')} AS \`latest\` FROM \`apps\` WHERE \`owner_user_id\` = ?`;
        const rows = primary
            ? await this.clients.db.pread(sql, [ownerUserId])
            : await this.clients.db.read(sql, [ownerUserId]);
        return rows[0]?.latest == null ? null : Number(rows[0].latest);
    }

    async setFiletypeAssociations(appId, types) {
        // Replace-all semantics. Capture the previous extension set so we
        // can drop their cached app lists in addition to the new ones.
        const previous =
            (await this.#readFiletypesByIds([appId])).get(appId) ?? [];
        // Canonicalize before storing — readers match on the bare lowercase
        // extension. Dedupe after normalizing: '.docx' and 'docx' in the
        // same call are one association, not two rows.
        const newTypes = [
            ...new Set(
                (Array.isArray(types) ? types : [])
                    .map(normalizeFiletype)
                    .filter(Boolean),
            ),
        ];

        // DELETE + multi-row INSERT in one transactional batch — partial
        // success would otherwise leave the row's filetype set in a state
        // that doesn't match either `previous` or `newTypes`.
        const entries = [
            {
                statement:
                    'DELETE FROM `app_filetype_association` WHERE `app_id` = ?',
                values: [appId],
            },
        ];
        if (newTypes.length > 0) {
            const placeholders = newTypes.map(() => '(?, ?)').join(', ');
            const values = newTypes.flatMap((t) => [appId, t]);
            entries.push({
                statement: `INSERT INTO \`app_filetype_association\` (\`app_id\`, \`type\`) VALUES ${placeholders}`,
                values,
            });
        }
        await this.clients.db.batchWrite(entries);

        // Cache keys are always the canonical form — normalize `previous`
        // too, since pre-existing rows may be stored dotted.
        const affected = new Set(
            [...previous.map(normalizeFiletype), ...newTypes].filter(Boolean),
        );
        if (affected.size === 0) return;
        // The cached row carries its associations.
        const app =
            (await this.#cache.read(this.#cache.key('id', appId))) ??
            (await this.#readFromDb('id', appId, { primary: true }));
        if (app) await this.tombstoneCacheKeys(this.#cacheKeysForApp(app));
        const keys = [...affected].map(
            (t) => `${FILETYPE_CACHE_KEY_PREFIX}:${t}`,
        );
        await this.publishCacheKeys({ keys, broadcast: true });
    }

    // -- Cache invalidation -------------------------------------------

    async invalidate(app) {
        await this.#cache.invalidate(app);
        await this.#invalidateListCachesForApps([app]);
    }

    /** Invalidate a deleted row; pass it as read _before_ the delete. */
    async markDeleted(app) {
        await this.#cache.markDeleted(app);
        await this.#invalidateListCachesForApps([app]);
    }

    /** Tombstoned, so a lagging replica can't cache the pre-write row back. */
    async #invalidateWritten(app) {
        await this.tombstoneCacheKeys(this.#cacheKeysForApp(app));
        await this.#invalidateListCachesForApps([app]);
    }

    /**
     * After a write to the row outside `update`: re-reads it from the primary
     * and tombstones its keys, so a lagging replica can't cache the old row
     * back. Returns the fresh row, or null when it is gone.
     *
     * @param {number} id
     * @returns {Promise<object | null>}
     */
    async invalidateWrittenById(id) {
        // Not `getById`: on a cache miss it would cache the replica's row.
        const fresh = await this.#readFromDb('id', id, { primary: true });
        if (fresh) await this.#invalidateWritten(fresh);
        return fresh;
    }

    /** `invalidateWrittenById` for a writer that holds the uid. */
    async invalidateWrittenByUid(uid) {
        const fresh = await this.#readFromDb('uid', uid, { primary: true });
        if (fresh) await this.#invalidateWritten(fresh);
        return fresh;
    }

    async invalidateById(id) {
        const app =
            (await this.#cache.read(this.#cache.key('id', id))) ??
            (await this.#readFromDb('id', id));
        if (app) await this.invalidate(app);
    }

    async invalidateByUid(uid) {
        const app =
            (await this.#cache.read(this.#cache.key('uid', uid))) ??
            (await this.#readFromDb('uid', uid));
        if (app) await this.invalidate(app);
    }

    /** Resolve an app by either uid or name; tries uid first, then name. */
    async resolveApp(identifier) {
        return (
            (await this.getByUid(identifier)) ??
            (await this.getByName(identifier))
        );
    }

    // -- Internals ----------------------------------------------------

    async #getByProperty(prop, value, { primary = false } = {}) {
        // A text column compared with a number casts the column, so only `id`
        // takes a number.
        if (
            typeof value !== 'string' &&
            !(prop === 'id' && typeof value === 'number')
        )
            return null;
        if (prop === 'uid' && !isStorableUid(value)) return null;
        return this.#cache.get(
            this.#cache.key(prop, value),
            async (fromPrimary) => {
                const app = await this.#readFromDb(prop, value, {
                    primary: fromPrimary,
                });
                if (!app) return null;
                return (
                    await this.#withFiletypes([app], { primary: fromPrimary })
                )[0];
            },
            { primary },
        );
    }

    /**
     * `apps` with `filetype_associations` set, so the cached row carries them.
     * `setFiletypeAssociations` invalidates the row.
     */
    async #withFiletypes(apps, { primary = false } = {}) {
        if (apps.length === 0) return apps;
        const byId = await this.#readFiletypesByIds(
            apps.map((app) => app.id),
            { primary },
        );
        for (const app of apps) {
            app.filetype_associations = byId.get(app.id) ?? [];
        }
        return apps;
    }

    /**
     * The INSERT for a new row: `written`'s columns, and `timestamp` stamped
     * from `createdAt` (unix seconds) instead of defaulted.
     */
    #insertStatement(written, createdAt) {
        const db = this.clients.db;
        const colList = [...Object.keys(written), 'timestamp']
            .map((c) => `\`${c}\``)
            .join(', ');
        const placeholders = [
            ...Object.keys(written).map(() => '?'),
            db.timestampFromUnixSql(),
        ].join(', ');
        return {
            sql: `INSERT INTO \`apps\` (${colList}) VALUES (${placeholders})${db.returningIdClause()}`,
            values: [...Object.values(written), createdAt],
        };
    }

    /**
     * The row `#insertStatement` wrote, built rather than read back from the
     * primary; cached on the way out.
     */
    async #createdApp(id, written, createdAt) {
        const app = this.#normalizeRow({
            ...APP_COLUMN_DEFAULTS,
            ...written,
            id,
            timestamp: this.clients.db.timestampValue(createdAt),
            created_epoch: createdAt,
            filetype_associations: [],
        });
        try {
            await this.#writeCache(app);
        } catch {
            // Best effort; the next read fills it.
        }
        return app;
    }

    async #readFromDb(prop, value, { primary = false } = {}) {
        const read = primary
            ? (sql, params) => this.clients.db.pread(sql, params)
            : (sql, params) => this.clients.db.read(sql, params);

        if (prop === 'name') {
            // Direct match on the live `apps.name` always wins — a current
            // owner of the name takes precedence over any historical
            // redirect still lingering in `old_app_names`.
            const directRows = await read(
                `SELECT *, ${this.#createdEpochColumn()} FROM \`apps\` WHERE \`name\` = ? LIMIT 1`,
                [value],
            );
            if (directRows.length > 0) {
                return this.#normalizeRow(directRows[0]);
            }
            return this.#resolveByOldName(value);
        }

        const rows = await read(
            `SELECT *, ${this.#createdEpochColumn()} FROM \`apps\` WHERE \`${prop}\` = ? LIMIT 1`,
            [value],
        );
        if (rows.length === 0) return null;
        return this.#normalizeRow(rows[0]);
    }

    /** The row's creation time as unix seconds. */
    #createdEpochColumn(alias = '') {
        const epoch = this.clients.db.unixSecondsSql(`${alias}\`timestamp\``);
        return `${epoch} AS \`created_epoch\``;
    }

    /** `old_app_names` timestamp below which a redirect has expired. */
    #oldNameCutoffClause() {
        return this.clients.db.case({
            sqlite: `datetime('now', '-${OLD_APP_NAME_TTL_MONTHS} months')`,
            postgres: `(NOW() - INTERVAL '${OLD_APP_NAME_TTL_MONTHS} months')`,
            otherwise: `(NOW() - INTERVAL ${OLD_APP_NAME_TTL_MONTHS} MONTH)`,
        });
    }

    /**
     * Resolve an app by a previously-used name via `old_app_names`. Read-only:
     * expired redirects are filtered here and pruned by `#recordOldAppName`.
     */
    async #resolveByOldName(name) {
        const rows = await this.clients.db.read(
            `SELECT a.*, ${this.#createdEpochColumn('a.')} FROM \`apps\` AS a
             INNER JOIN \`old_app_names\` AS o ON o.\`app_uid\` = a.\`uid\`
             WHERE o.\`name\` = ? AND o.\`timestamp\` >= ${this.#oldNameCutoffClause()}
             ORDER BY o.\`timestamp\` DESC
             LIMIT 1`,
            [name],
        );
        if (rows.length === 0) return null;
        return this.#normalizeRow(rows[0]);
    }

    /**
     * List pages are cached under their owner's generation, or the `all`
     * generation when unscoped; a write replaces the generation instead of
     * finding the pages. Null when redis is unavailable.
     */
    async #listGeneration(ownerUserId) {
        const key = this.#listGenerationKey(ownerUserId ?? 'all');
        try {
            const current = await this.clients.redis.get(key);
            if (current) return current;
            const fresh = uuidv4();
            const created = await this.clients.redis.set(
                key,
                fresh,
                'EX',
                LIST_GENERATION_TTL_SECONDS,
                'NX',
            );
            return created ? fresh : await this.clients.redis.get(key);
        } catch {
            return null;
        }
    }

    /**
     * The scope's list generation, null while its apps changed moments ago, and
     * whether they did, in one round trip.
     */
    async #listState(ownerUserId) {
        const scope = ownerUserId ?? 'all';
        let current;
        let changed = false;
        try {
            const results =
                (await this.clients.redis
                    .pipeline()
                    .get(this.#listGenerationKey(scope))
                    .exists(this.#listChangedKey(scope))
                    .exec()) ?? [];
            current = results[0]?.[1];
            changed = Number(results[1]?.[1]) > 0;
        } catch {
            return { generation: null, changed: false };
        }
        if (changed) return { generation: null, changed };
        const generation =
            typeof current === 'string'
                ? current
                : await this.#listGeneration(ownerUserId);
        return { generation, changed };
    }

    #listGenerationKey(scope) {
        return `${LIST_CACHE_KEY_PREFIX}:gen:${scope}`;
    }

    #cacheKeysForApp(app) {
        return this.#cache.keysFor(app);
    }

    /** Caches `app` on this node unless it was deleted. Never throws. */
    #writeCache(app) {
        return this.#cache.write([app]);
    }

    async #writeListCache(cacheKey, apps) {
        try {
            await this.clients.redis.set(
                cacheKey,
                JSON.stringify(apps),
                'EX',
                LIST_CACHE_TTL_SECONDS,
            );
        } catch {
            // The next read fills it.
        }
    }

    /** Orphans every cached page these apps' owners, or anyone, could see. */
    async #invalidateListCachesForApps(apps) {
        const scopes = new Set(['all']);
        for (const app of apps) {
            if (app?.owner_user_id != null) scopes.add(app.owner_user_id);
        }
        // Before the generation, so a node that sees the new generation also
        // reads the primary until its replica catches up.
        await this.publishCacheKeys({
            keys: [...scopes].map((scope) => this.#listChangedKey(scope)),
            serializedData: '1',
            ttlSeconds: CACHE_TOMBSTONE_TTL_SECONDS,
            broadcast: true,
        });
        await this.publishCacheKeys({
            keys: [...scopes].map((scope) => this.#listGenerationKey(scope)),
            serializedData: uuidv4(),
            ttlSeconds: LIST_GENERATION_TTL_SECONDS,
            broadcast: true,
        });
    }

    #indexUrlMatch(candidates) {
        const variants = new Set(candidates);
        for (const candidate of candidates) {
            if (!candidate.includes('xn--')) continue;
            try {
                const parsed = new URL(candidate);
                const unicodeHost = domainToUnicode(parsed.hostname);
                if (unicodeHost && unicodeHost !== parsed.hostname) {
                    variants.add(
                        candidate.replace(
                            `//${parsed.hostname}`,
                            `//${unicodeHost}`,
                        ),
                    );
                }
            } catch {
                // Legacy invalid URLs can still be compared literally.
            }
        }
        const values = [...variants];
        const placeholders = values.map(() => '?').join(', ');
        const indexed = `\`index_url\` IN (${placeholders})`;
        // Keep the indexed predicate; the exact comparison filters its matches.
        return this.clients.db.case({
            mysql: {
                predicate: `${indexed} AND ${this.#exactIndexUrlColumn()} IN (${placeholders})`,
                params: [...values, ...values],
            },
            otherwise: { predicate: indexed, params: values },
        });
    }

    #exactIndexUrlColumn() {
        return this.clients.db.case({
            mysql: '`index_url` COLLATE utf8mb4_bin',
            otherwise: '`index_url`',
        });
    }

    /**
     * `metadata` to store: a caller-supplied creator key is dropped, and
     * `createdByApp` (when set) written in its place.
     */
    #withCreatedByApp(metadata, createdByApp) {
        let parsed = metadata;
        if (typeof metadata === 'string') {
            try {
                parsed = JSON.parse(metadata);
            } catch {
                parsed = null;
            }
        }
        const isObject =
            parsed !== null &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed);
        if (createdByApp === null) {
            if (!isObject || !Object.hasOwn(parsed, CREATED_BY_APP_KEY)) {
                return metadata;
            }
            const {
                [CREATED_BY_APP_KEY]: _dropped,
                [METADATA_NULL_KEY]: wasNull,
                ...rest
            } = parsed;
            return wasNull && Object.keys(rest).length === 0
                ? null
                : JSON.stringify(rest);
        }
        const {
            [CREATED_BY_APP_KEY]: _ignored,
            [METADATA_NULL_KEY]: _ignoredNull,
            ...rest
        } = isObject ? parsed : {};
        return JSON.stringify({
            ...rest,
            [CREATED_BY_APP_KEY]: createdByApp,
            ...(isObject ? {} : { [METADATA_NULL_KEY]: true }),
        });
    }

    #filterEditable(fields) {
        const out = {};
        for (const [k, v] of Object.entries(fields)) {
            if (READ_ONLY_COLUMNS.has(k)) continue;
            // Keys become column names in the statement.
            if (!COLUMN_NAME.test(k)) {
                throw new Error(`AppStore: invalid column name ${k}`);
            }
            if (k === 'index_url' && typeof v === 'string' && v) {
                try {
                    out[k] = new URL(v).href;
                    continue;
                } catch {
                    // Preserve legacy values; public writes validate URLs at the edge.
                }
            }
            out[k] =
                APP_BOOLEAN_COLUMNS.has(k) && v !== null && v !== undefined
                    ? this.clients.db.booleanValue(Boolean(v))
                    : v;
        }
        return out;
    }

    #normalizeRow(row) {
        if (!row) return null;
        // Coerce booleans
        for (const key of [
            'godmode',
            'background',
            'maximize_on_start',
            'protected',
            'is_private',
            'approved_for_listing',
            'approved_for_opening_items',
            'approved_for_incentive_program',
            'feedback_enabled',
        ]) {
            if (row[key] !== undefined) row[key] = Boolean(row[key]);
        }
        // Parse metadata
        if (typeof row.metadata === 'string') {
            try {
                row.metadata = JSON.parse(row.metadata);
            } catch {
                row.metadata = null;
            }
        }
        // Lifted out so client views never carry it.
        if (
            row.metadata &&
            typeof row.metadata === 'object' &&
            Object.hasOwn(row.metadata, CREATED_BY_APP_KEY)
        ) {
            const {
                [CREATED_BY_APP_KEY]: createdByApp,
                [METADATA_NULL_KEY]: wasNull,
                ...rest
            } = row.metadata;
            row.created_by_app = createdByApp ?? null;
            row.metadata =
                wasNull && Object.keys(rest).length === 0 ? null : rest;
        } else if (row.metadata !== undefined) {
            row.created_by_app ??= null;
        }
        if (row.created_epoch !== undefined && row.created_epoch !== null) {
            row.created_epoch = Number(row.created_epoch);
        }
        // Alias created_at
        if (row.timestamp !== undefined && row.created_at === undefined) {
            row.created_at = row.timestamp;
        }
        return row;
    }

    appStatsCachePrefix = 'appstats:';

    #openCountCacheKey(uid) {
        return `${this.appStatsCachePrefix}open:${uid}`;
    }
    #userCountCacheKey(uid) {
        return `${this.appStatsCachePrefix}user:${uid}`;
    }

    /**
     * Batched, cached all-time { open_count, user_count } for a set of apps.
     *
     * Flow: pipelined redis MGET → on miss, one ClickHouse (or MySQL) query for
     * all misses at once → backfill cache. Apps with no rows in `app_opens`
     * resolve to zero counts. Returns `Map<uid, stats>`.
     */
    async getAppsStats(appUids) {
        const uids = Array.isArray(appUids)
            ? [...new Set(appUids.filter((u) => typeof u === 'string' && u))]
            : [];
        const stats = new Map();
        if (uids.length === 0) return stats;

        let cacheResults = [];
        try {
            const pipeline = this.clients.redis.pipeline();
            for (const uid of uids) {
                pipeline.get(this.#openCountCacheKey(uid));
                pipeline.get(this.#userCountCacheKey(uid));
            }
            cacheResults = (await pipeline.exec()) ?? [];
        } catch {
            // Fall through — treat everything as a miss.
        }

        const missing = [];
        for (let i = 0; i < uids.length; i++) {
            const uid = uids[i];
            const openEntry = cacheResults[i * 2];
            const userEntry = cacheResults[i * 2 + 1];
            const openVal = openEntry?.[1];
            const userVal = userEntry?.[1];
            if (openVal != null && userVal != null) {
                const o = parseInt(openVal, 10);
                const u = parseInt(userVal, 10);
                if (!Number.isNaN(o) && !Number.isNaN(u)) {
                    stats.set(uid, {
                        open_count: o,
                        user_count: u,
                        referral_count: null,
                    });
                    continue;
                }
            }
            missing.push(uid);
        }

        if (missing.length > 0) {
            const fresh = await this.#queryStatsForUids(missing);
            const writePipe = this.clients.redis.pipeline();
            for (const uid of missing) {
                const row = fresh.get(uid) ?? { open_count: 0, user_count: 0 };
                stats.set(uid, { ...row, referral_count: null });
                writePipe.set(
                    this.#openCountCacheKey(uid),
                    String(row.open_count),
                    'EX',
                    STATS_CACHE_TTL_SECONDS,
                );
                writePipe.set(
                    this.#userCountCacheKey(uid),
                    String(row.user_count),
                    'EX',
                    STATS_CACHE_TTL_SECONDS,
                );
            }
            writePipe.exec().catch(() => {});
        }

        return stats;
    }

    /**
     * Detailed / period-filtered / grouped stats for a single app. Deliberately
     * uncached — UI-driven, rarely repeated with the exact same args, and
     * ClickHouse is fast enough at interactive latency.
     *
     * @param {object} [options]
     * @param {string} [options.period='all'] — today, yesterday, 7d, 30d,
     *   this_week, last_week, this_month, last_month, this_year, last_year,
     *   12m, all. Default is `'all'`
     * @param {string} [options.grouping] — hour, day, week, month, year
     * @param {number | string | Date} [options.createdAt] — app creation ts;
     *   used to bound the `all` period
     */
    async getAppStatsDetailed(appUid, options = {}) {
        const requested = options.period ?? 'all';
        const period = Object.hasOwn(STATS_PERIOD_ALIASES, requested)
            ? STATS_PERIOD_ALIASES[requested]
            : requested;
        if (typeof period !== 'string' || !STATS_PERIODS.has(period)) {
            throw new HttpError(
                400,
                `Invalid period. Supported: ${[...STATS_PERIODS].join(', ')}`,
                { legacyCode: 'bad_request' },
            );
        }
        const grouping = options.grouping;
        const timeRange = this.#computeTimeRange(period, options.createdAt);
        const clickhouse = this.clients.clickhouse;

        if (grouping) {
            if (
                typeof grouping !== 'string' ||
                !Object.hasOwn(MYSQL_DATE_FORMATS, grouping)
            ) {
                throw new HttpError(
                    400,
                    'Invalid grouping. Supported: hour, day, week, month, year',
                    { legacyCode: 'bad_request' },
                );
            }
            return this.#queryGroupedStats(
                appUid,
                timeRange,
                grouping,
                clickhouse,
            );
        }

        return this.#querySingleStats(appUid, timeRange, clickhouse);
    }

    // -- Stats internals ----------------------------------------------

    async #queryStatsForUids(requestedUids) {
        const out = new Map();
        // Marketplace callers pass item ids too. One longer than an app uid
        // can't have opens, so leave it at zero rather than query it.
        const uids = requestedUids.filter(
            (u) => Buffer.byteLength(u, 'utf8') <= APP_UID_MAX_BYTES,
        );
        if (uids.length === 0) return out;

        const clickhouse = this.clients.clickhouse;
        if (clickhouse) {
            const results = await runWithConcurrencyLimit(
                chunk(uids, CLICKHOUSE_UIDS_PER_QUERY),
                4,
                async (batch) => {
                    const res = await clickhouse.query({
                        query: `
                            SELECT app_uid,
                                   uniqExact((user_id, intDiv(ts, ${APP_OPEN_COUNT_PERIOD_SECONDS}))) AS open_count,
                                   count(DISTINCT user_id) AS user_count
                            FROM app_opens
                            WHERE app_uid IN {uids:Array(String)}
                            GROUP BY app_uid
                        `,
                        query_params: { uids: batch.map((u) => String(u)) },
                        format: 'JSONEachRow',
                    });
                    return res.json();
                },
            );
            for (const row of results.flat()) {
                out.set(row.app_uid, {
                    open_count: parseInt(row.open_count, 10) || 0,
                    user_count: parseInt(row.user_count, 10) || 0,
                });
            }
            return out;
        }

        const placeholders = uids.map(() => '?').join(',');
        const rows = await this.clients.db.read(
            `SELECT app_uid,
                    ${this.clients.db.countDistinctUserPeriods('user_id', 'ts', APP_OPEN_COUNT_PERIOD_SECONDS)} AS open_count,
                    COUNT(DISTINCT user_id) AS user_count
             FROM app_opens
             WHERE app_uid IN (${placeholders})
             GROUP BY app_uid`,
            uids,
        );
        for (const row of rows) {
            out.set(row.app_uid, {
                open_count: parseInt(row.open_count, 10) || 0,
                user_count: parseInt(row.user_count, 10) || 0,
            });
        }
        return out;
    }

    async #querySingleStats(appUid, timeRange, clickhouse) {
        if (clickhouse) {
            const query_params = { appUid: String(appUid) };
            let timeCond = '';
            if (timeRange) {
                query_params.tsStart = Math.floor(timeRange.start / 1000);
                query_params.tsEnd = Math.floor(timeRange.end / 1000);
                timeCond = 'AND ts >= {tsStart:Int64} AND ts < {tsEnd:Int64}';
            }
            const res = await clickhouse.query({
                query: `
                    SELECT uniqExact((user_id, intDiv(ts, ${APP_OPEN_COUNT_PERIOD_SECONDS}))) AS open_count,
                           count(DISTINCT user_id) AS user_count
                    FROM app_opens
                    WHERE app_uid = {appUid:String}
                    ${timeCond}
                `,
                query_params,
                format: 'JSONEachRow',
            });
            const rows = await res.json();
            const row = rows[0] ?? { open_count: 0, user_count: 0 };
            return {
                open_count: parseInt(row.open_count, 10) || 0,
                user_count: parseInt(row.user_count, 10) || 0,
            };
        }

        // ts is stored as unix seconds; timeRange.start/end are ms.
        const params = timeRange
            ? [appUid, timeRange.start / 1000, timeRange.end / 1000]
            : [appUid];
        const where = timeRange ? 'AND ts >= ? AND ts < ?' : '';
        const rows = await this.clients.db.read(
            `SELECT ${this.clients.db.countDistinctUserPeriods('user_id', 'ts', APP_OPEN_COUNT_PERIOD_SECONDS)} AS open_count,
                    COUNT(DISTINCT user_id) AS user_count
             FROM app_opens
             WHERE app_uid = ? ${where}`,
            params,
        );
        const row = rows[0] ?? { open_count: 0, user_count: 0 };
        return {
            open_count: parseInt(row.open_count, 10) || 0,
            user_count: parseInt(row.user_count, 10) || 0,
            referral_count: null,
        };
    }

    async #queryGroupedStats(appUid, timeRange, grouping, clickhouse) {
        const allPeriods = this.#generateAllPeriods(
            new Date(timeRange.start),
            new Date(timeRange.end),
            grouping,
        );

        if (clickhouse) {
            const groupBy = CLICKHOUSE_GROUP_BY_FORMATS[grouping];
            const res = await clickhouse.query({
                query: `
                    SELECT ${groupBy} AS period,
                           uniqExact((user_id, intDiv(ts, ${APP_OPEN_COUNT_PERIOD_SECONDS}))) AS open_count,
                           count(DISTINCT user_id) AS user_count
                    FROM app_opens
                    WHERE app_uid = {appUid:String}
                    AND ts >= {tsStart:Int64} AND ts < {tsEnd:Int64}
                    GROUP BY period
                    ORDER BY period
                `,
                query_params: {
                    appUid: String(appUid),
                    tsStart: Math.floor(timeRange.start / 1000),
                    tsEnd: Math.floor(timeRange.end / 1000),
                },
                format: 'JSONEachRow',
            });
            const rows = await res.json();
            const processed = rows.map((r) => ({
                period: new Date(r.period),
                open_count: parseInt(r.open_count, 10) || 0,
                user_count: parseInt(r.user_count, 10) || 0,
            }));
            return this.#assembleGroupedResult(processed, allPeriods, grouping);
        }

        const timeFormat = MYSQL_DATE_FORMATS[grouping];
        const params = [appUid, timeRange.start / 1000, timeRange.end / 1000];
        // ts is stored as unix seconds — no /1000 in the date conversion.
        const periodExpr = this.clients.db.case({
            mysql: `DATE_FORMAT(FROM_UNIXTIME(ts), '${timeFormat}')`,
            sqlite: `STRFTIME('${SQLITE_DATE_FORMATS[grouping]}', datetime(ts, 'unixepoch'))`,
            postgres: `TO_CHAR(TO_TIMESTAMP(ts), '${this.#postgresDateFormat(grouping)}')`,
            otherwise: `DATE_FORMAT(FROM_UNIXTIME(ts), '${timeFormat}')`,
        });
        const rows = await this.clients.db.read(
            `SELECT ${periodExpr} AS period,
                    ${this.clients.db.countDistinctUserPeriods('user_id', 'ts', APP_OPEN_COUNT_PERIOD_SECONDS)} AS open_count,
                    COUNT(DISTINCT user_id) AS user_count
             FROM app_opens
             WHERE app_uid = ? AND ts >= ? AND ts < ?
             GROUP BY period
             ORDER BY period`,
            params,
        );
        const processed = rows.map((r) => ({
            period: r.period,
            open_count: parseInt(r.open_count, 10) || 0,
            user_count: parseInt(r.user_count, 10) || 0,
        }));
        return this.#assembleGroupedResult(processed, allPeriods, grouping);
    }

    #postgresDateFormat(grouping) {
        switch (grouping) {
            case 'hour':
                return 'YYYY-MM-DD HH24:00:00';
            case 'day':
                return 'YYYY-MM-DD';
            case 'week':
                return 'IYYY-IW';
            case 'month':
                return 'YYYY-MM';
            case 'year':
                return 'YYYY';
            default:
                return 'YYYY-MM-DD';
        }
    }

    #assembleGroupedResult(rows, allPeriods, grouping) {
        // Totals come from raw rows so they survive even if a row's
        // period key fails to match an `allPeriods` entry (e.g. timezone
        // edge cases). Matches v1 AppInformationService.get_stats behaviour.
        let totalOpen = 0;
        let totalUser = 0;
        for (const r of rows) {
            totalOpen += r.open_count;
            totalUser += r.user_count;
        }
        const dataMap = new Map(
            rows.map((r) => [this.#normalizePeriodKey(r.period, grouping), r]),
        );
        const open = [];
        const user = [];
        for (const p of allPeriods) {
            const match = dataMap.get(p.period);
            open.push({ period: p.period, count: match?.open_count ?? 0 });
            user.push({ period: p.period, count: match?.user_count ?? 0 });
        }
        return {
            open_count: totalOpen,
            user_count: totalUser,
            grouped_stats: { open_count: open, user_count: user },
            referral_count: null,
        };
    }

    #normalizePeriodKey(period, grouping) {
        if (!(period instanceof Date)) return period;
        switch (grouping) {
            case 'hour':
                return `${period.toISOString().slice(0, 13)}:00:00`;
            case 'day':
                return period.toISOString().slice(0, 10);
            case 'week':
                return this.#isoWeekKey(period);
            case 'month':
                return period.toISOString().slice(0, 7);
            case 'year':
                return period.getFullYear().toString();
            default:
                return period.toISOString();
        }
    }

    #computeTimeRange(period, createdAt) {
        const now = new Date();
        const today = new Date(
            now.getFullYear(),
            now.getMonth(),
            now.getDate(),
        );
        switch (period) {
            case 'today':
                return { start: today.getTime(), end: now.getTime() };
            case 'yesterday': {
                const y = new Date(today);
                y.setDate(y.getDate() - 1);
                return { start: y.getTime(), end: today.getTime() - 1 };
            }
            case '7d': {
                const s = new Date(now);
                s.setDate(s.getDate() - 7);
                return { start: s.getTime(), end: now.getTime() };
            }
            case '30d': {
                const s = new Date(now);
                s.setDate(s.getDate() - 30);
                return { start: s.getTime(), end: now.getTime() };
            }
            case 'this_week': {
                const s = new Date(
                    now.getFullYear(),
                    now.getMonth(),
                    now.getDate() - now.getDay(),
                );
                return { start: s.getTime(), end: now.getTime() };
            }
            case 'last_week': {
                const s = new Date(
                    now.getFullYear(),
                    now.getMonth(),
                    now.getDate() - now.getDay() - 7,
                );
                const e = new Date(
                    now.getFullYear(),
                    now.getMonth(),
                    now.getDate() - now.getDay(),
                );
                return { start: s.getTime(), end: e.getTime() - 1 };
            }
            case 'this_month': {
                const s = new Date(now.getFullYear(), now.getMonth(), 1);
                return { start: s.getTime(), end: now.getTime() };
            }
            case 'last_month': {
                const s = new Date(now.getFullYear(), now.getMonth() - 1, 1);
                const e = new Date(now.getFullYear(), now.getMonth(), 1);
                return { start: s.getTime(), end: e.getTime() - 1 };
            }
            case 'this_year': {
                const s = new Date(now.getFullYear(), 0, 1);
                return { start: s.getTime(), end: now.getTime() };
            }
            case 'last_year': {
                const s = new Date(now.getFullYear() - 1, 0, 1);
                const e = new Date(now.getFullYear(), 0, 1);
                return { start: s.getTime(), end: e.getTime() - 1 };
            }
            case '12m': {
                const s = new Date(now);
                s.setMonth(s.getMonth() - 12);
                return { start: s.getTime(), end: now.getTime() };
            }
            case 'all': {
                const start = createdAt ? new Date(createdAt).getTime() : 0;
                return { start, end: now.getTime() };
            }
            default:
                return { start: 0, end: now.getTime() };
        }
    }

    #generateAllPeriods(startDate, endDate, grouping) {
        const out = [];
        const cur = new Date(startDate);
        if (Number.isNaN(cur.getTime())) return out;
        if (grouping === 'week') {
            // From the week's Monday, so stepping a week at a time also
            // reaches the week the range ends in.
            cur.setUTCDate(cur.getUTCDate() - ((cur.getUTCDay() + 6) % 7));
        }
        while (cur <= endDate) {
            let period;
            switch (grouping) {
                case 'hour':
                    period = `${cur.toISOString().slice(0, 13)}:00:00`;
                    cur.setHours(cur.getHours() + 1);
                    break;
                case 'day':
                    period = cur.toISOString().slice(0, 10);
                    cur.setDate(cur.getDate() + 1);
                    break;
                case 'week':
                    period = this.#isoWeekKey(cur);
                    cur.setUTCDate(cur.getUTCDate() + 7);
                    break;
                case 'month':
                    period = cur.toISOString().slice(0, 7);
                    cur.setMonth(cur.getMonth() + 1);
                    break;
                case 'year':
                    period = cur.getFullYear().toString();
                    cur.setFullYear(cur.getFullYear() + 1);
                    break;
                default:
                    return out;
            }
            if (out.length >= MAX_STATS_BUCKETS) {
                throw new HttpError(
                    400,
                    `Too many ${grouping} buckets for this period; pick a shorter period or a coarser grouping (at most ${MAX_STATS_BUCKETS})`,
                    { legacyCode: 'bad_request' },
                );
            }
            out.push({ period, count: 0 });
        }
        return out;
    }

    // `<ISO year>-<ISO week>` in UTC. A week belongs to the year its
    // Thursday falls in, so 2025-12-29 is `2026-01`.
    #isoWeekKey(date) {
        const thursday = new Date(
            Date.UTC(
                date.getUTCFullYear(),
                date.getUTCMonth(),
                date.getUTCDate(),
            ),
        );
        thursday.setUTCDate(
            thursday.getUTCDate() + 3 - ((thursday.getUTCDay() + 6) % 7),
        );
        const year = thursday.getUTCFullYear();
        const week =
            1 + Math.floor((thursday - Date.UTC(year, 0, 1)) / 604800000);
        return `${year}-${String(week).padStart(2, '0')}`;
    }
}
