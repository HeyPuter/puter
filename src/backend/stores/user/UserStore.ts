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

import type {
    BatchEntry,
    WriteResult,
} from '../../clients/database/DatabaseClient.js';
import { isRolledBackError } from '../../clients/database/retriableErrors.js';
import { HttpError } from '../../core/http/index.js';
import { chunk } from '../../util/concurrency.js';
import { isUniqueViolation } from '../../util/dbError.js';
import { cleanEmail, isSameAddress } from '../../util/email.js';
import { fitsCharset, type NarrowCharset } from '../../util/narrowCharset.js';
import { normalizeReferralCode } from '../../util/referralCode.js';
import { PuterStore } from '../types';

/** What a guarded user write runs with, in one transaction. */
export interface GuardedWrite {
    /** A further condition the write checks, for authority held elsewhere. */
    onlyIf?: { sql: string; values: readonly unknown[] };
    /** Rows to lock before the account's. */
    lockFirst?: BatchEntry[];
    /**
     * A statement that must land exactly when the write does. Given the write's
     * own condition over `user`, it runs just before the write with the
     * account's row locked.
     */
    recordIfWritten?: (where: {
        sql: string;
        values: readonly unknown[];
    }) => BatchEntry;
}

// -- Types ------------------------------------------------------------

/**
 * Canonical user row. Typed fields cover everything auth/acl/quota code
 * actually reads; `[k: string]: unknown` keeps the escape hatch for lesser-used
 * columns the store doesn't surface yet.
 *
 * Note: `suspended` / `email_confirmed` / `requires_email_confirmation` come
 * off the DB as MySQL TINYINT or SQLite INTEGER — 0 or 1. We coerce to booleans
 * in `#normalizeRow` so downstream code gets consistent types.
 */
export interface UserRow {
    id: number;
    uuid: string;
    username: string;
    email?: string | null;
    /** True when an admin has suspended the account. */
    suspended?: boolean;
    /**
     * When the account was suspended, as unix seconds; null while not
     * suspended.
     */
    suspended_at?: number | null;
    /** True when the user has confirmed the email currently on file. */
    email_confirmed?: boolean;
    /** True for accounts that must confirm email before taking most actions. */
    requires_email_confirmation?: boolean;
    /** Metadata JSON blob; decoded on read when the DB returns it as a string. */
    metadata?: Record<string, unknown>;
    /** Abuse v2 reputation score recorded at signup (DB default 100). */
    reputation?: number;
    /** E.164 phone number collected during SMS verification. */
    phone?: string | null;
    /** Minted on demand, so null until the account asks for one. */
    referral_code?: string | null;
    /** `user.id` of the account whose referral code this one signed up with. */
    referred_by?: number | null;
    /** True while the account must complete SMS phone verification before use. */
    requires_phone_verification?: boolean;
    /** True while the account must complete credit-card verification before use. */
    requires_card_verification?: boolean;
    /**
     * 1 while the account holds an admin-issued password. Numeric on every
     * dialect, so not normalized.
     */
    requires_password_change?: number;
    /** Unix seconds after which an admin-issued password stops authenticating. */
    temp_password_expires_at?: number | string | null;
    /**
     * Stable per card, written only on a successful check; its presence means
     * "verified a card".
     */
    card_fingerprint?: string | null;
    /** TLS fingerprint of the request that created the account, if known. */
    signup_tls_fingerprint?: string | null;
    /**
     * Home region this account's data belongs in - a node id from
     * `IConfig.servers`, not a storage region. Null for accounts that predate
     * the column, which fall back to `signup_server`; `resolveHomeRegion` is
     * the one place that precedence lives.
     */
    home?: string | null;
    password?: string;
    [k: string]: unknown;
}

/**
 * Identifying properties the store will look users up by. Adding a new property
 * is as simple as adding a key here — lookups + cache fan-out follow
 * automatically.
 */
export const USER_ID_PROPERTIES = [
    'id',
    'uuid',
    'username',
    'email',
    'referral_code',
] as const;
export type UserIdProperty = (typeof USER_ID_PROPERTIES)[number];

// -- Constants --------------------------------------------------------

const CACHE_KEY_PREFIX = 'users';
const CACHE_TTL_SECONDS = 15 * 60;
// Tie-break for address lookups that can match more than one row. An address is
// "owned" by a confirmed account, or failing that by one holding a password;
// everything else is an unconfirmed placeholder that anyone may still claim.
// Ordering by that precedence (then by age) makes every guard, login and
// recovery resolve the same address to the same row.
const EMAIL_OWNER_ORDER =
    'ORDER BY `email_confirmed` DESC, (`password` IS NOT NULL) DESC, `id` ASC';

/**
 * Unique index backing "at most one row owns an address". Application checks
 * race — two signups can both read "address is free" and both insert — so this
 * is the only thing that actually holds the invariant. Writes that can lose
 * that race have to recognise the violation and turn it into the same message
 * the pre-check would have produced.
 */
export const OWNED_EMAIL_INDEX = 'idx_user_owned_email';

export const isOwnedEmailConflict = (e: unknown): boolean => {
    if (!isUniqueViolation(e)) return false;
    // Other unique columns on `user` (username, uuid, referral_code) raise the
    // same code and must keep their own error handling.
    return ((e as { message?: string }).message ?? '').includes(
        OWNED_EMAIL_INDEX,
    );
};
// Cap on placeholders per `IN (?, ?, …)` query. SQLite's default parameter
// limit is 999; staying well under that keeps `getByIds` portable across
// backends without splitting the cap by driver.
const BULK_QUERY_CHUNK_SIZE = 200;

// `user` columns narrower than the utf8mb4 connection. Reads skip the DB for a
// value that cannot be stored there (no row can match, and MySQL would fail
// the statement); writes are refused before MySQL throws on conversion.
// `clean_email` and `phone` hold only what `email` and a dialled number can.
const NARROW_USER_COLUMNS: ReadonlyMap<string, NarrowCharset> = new Map([
    ['username', 'ascii'],
    ['uuid', 'latin1'],
    ['email', 'latin1'],
    ['clean_email', 'latin1'],
    ['phone', 'latin1'],
]);
const fitsUserColumn = (column: string, value: string): boolean => {
    const charset = NARROW_USER_COLUMNS.get(column);
    return charset === undefined || fitsCharset(value, charset);
};
/** Whether `user.email` can hold this address; no account holds one it can't. */
export const fitsUserEmail = (email: string): boolean =>
    fitsUserColumn('email', email);
/** `suspended_reason` of an account whose deletion is under way. */
export const PENDING_DELETION_REASON = 'pending_deletion';

/** The most holders of one address `listEmailHolders` reads. */
export const EMAIL_HOLDERS_LIMIT = 50;

/** A clear of an unconfirmed address, ready to go in a transaction. */
type PreparedClear = {
    id: number;
    entry: BatchEntry;
    before: UserRow | null;
    touchesSecurity: boolean;
};

/** What taking an unconfirmed address off an account writes to it. */
const CLEARED_EMAIL: Readonly<Record<string, boolean | null>> = {
    email: null,
    clean_email: null,
    requires_email_confirmation: false,
    email_confirm_code: null,
    email_confirm_token: null,
};

/** Distinct ids, ascending: the order every release batch locks rows in. */
const lockOrder = (ids: number[]): number[] =>
    [...new Set(ids.map(Number))].sort((a, b) => a - b);

/**
 * What removing an account's password writes: the forced change and recovery go
 * too.
 */
const WITHOUT_PASSWORD: Readonly<Record<string, number | null>> = {
    password: null,
    requires_password_change: 0,
    temp_password_expires_at: null,
    pass_recovery_token: null,
};

const SUSPENSION_COLUMNS = ['suspended', 'suspended_at', 'suspended_reason'];
const NOT_PENDING_DELETION = `(\`suspended_reason\` IS NULL OR \`suspended_reason\` <> '${PENDING_DELETION_REASON}')`;

const USER_BOOLEAN_COLUMNS: ReadonlySet<string> = new Set([
    'requires_email_confirmation',
    'email_confirmed',
    'requires_phone_verification',
    'requires_card_verification',
    'dev_approved_for_incentive_program',
    'dev_joined_incentive_program',
    'suspended',
    'unsubscribed',
    'otp_enabled',
]);

const assertLatin1Writable = (fields: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(fields)) {
        if (typeof value !== 'string') continue;
        if (fitsUserColumn(key, value)) continue;
        const err = new Error(
            `User field '${key}' contains characters outside ${NARROW_USER_COLUMNS.get(key)}`,
        );
        (err as { code?: string }).code = 'userFieldNotLatin1';
        throw err;
    }
};

// -- UserStore --------------------------------------------------------

/**
 * Persistence + cache for the `user` table. Provides a multi-key Redis cache
 * over property-indexed lookups and thin `user`-table accessors.
 *
 * Intentionally NOT folded in:
 *
 * - `generate_default_fsentries` (filesystem concern; belongs with FS)
 * - `whoami.get_details` enrichment (service-level, not store)
 * - Runtime identifying-property registration — the identifying properties are
 *   declared inline in `USER_ID_PROPERTIES`; callers that need more add the
 *   property to that tuple.
 */
export class UserStore extends PuterStore {
    readonly #cache = this.rowCache<UserRow>({
        prefix: CACHE_KEY_PREFIX,
        props: USER_ID_PROPERTIES,
        ttlSeconds: CACHE_TTL_SECONDS,
        writeKeysFor: (user) => this.#cacheKeysToWrite(user),
    });

    // -- Reads --------------------------------------------------------

    async getById(
        id: number,
        opts: { cached?: boolean; force?: boolean } = {},
    ): Promise<UserRow | null> {
        return this.getByProperty('id', id, opts);
    }

    async getByUuid(
        uuid: string,
        opts: { cached?: boolean; force?: boolean } = {},
    ): Promise<UserRow | null> {
        return this.getByProperty('uuid', uuid, opts);
    }

    async getByUsername(
        username: string,
        opts: { cached?: boolean; force?: boolean } = {},
    ): Promise<UserRow | null> {
        return this.getByProperty('username', username, opts);
    }

    async getByEmail(
        email: string,
        opts: { cached?: boolean; force?: boolean } = {},
    ): Promise<UserRow | null> {
        return this.getByProperty('email', email, opts);
    }

    /**
     * Resolve a referral code to the account that owns it.
     *
     * Codes are stored canonically (upper case), so the lookup normalizes
     * first: on a case-sensitive collation a typed-in lower-case code would
     * otherwise miss the row, and a case-varying code would resolve to the same
     * account under two different cache keys. A value outside the stored shape
     * can't match any row, so it never reaches the DB.
     */
    async getByReferralCode(
        code: string,
        opts: { cached?: boolean; force?: boolean } = {},
    ): Promise<UserRow | null> {
        const normalized = normalizeReferralCode(code);
        if (!normalized) return null;
        return this.getByProperty('referral_code', normalized, opts);
    }

    /**
     * Which of these accounts are suspended, read from the primary.
     *
     * Deliberately not `getByIds`, which answers from cache: a caller deciding
     * whether to suspend an account needs the row as it is now, not as it was
     * when something last cached it.
     */
    async getSuspendedByIds(ids: number[]): Promise<Map<number, boolean>> {
        const out = new Map<number, boolean>();
        const unique = [
            ...new Set(
                (Array.isArray(ids) ? ids : []).filter(
                    (id): id is number => typeof id === 'number',
                ),
            ),
        ];
        for (const batch of chunk(unique, BULK_QUERY_CHUNK_SIZE)) {
            const placeholders = batch.map(() => '?').join(', ');
            const rows = (await this.clients.db.pread(
                `SELECT \`id\`, \`suspended\` FROM \`user\` WHERE \`id\` IN (${placeholders})`,
                batch,
            )) as Array<{ id: number; suspended: unknown }>;
            for (const row of rows) {
                out.set(Number(row.id), Boolean(row.suspended));
            }
        }
        return out;
    }

    /**
     * Batched lookup by id. Dedupes input ids, reads cache via a pipelined
     * MGET, and resolves remaining misses with a single `SELECT … WHERE id IN
     * (…)` per chunk. Use this in place of `Promise.all(ids.map(getById))` to
     * avoid one connection per row on large id sets.
     *
     * Missing ids (no DB row) are simply absent from the returned map.
     */
    async getByIds(ids: number[]): Promise<Map<number, UserRow>> {
        const numericIds = (Array.isArray(ids) ? ids : []).filter(
            (id): id is number => typeof id === 'number',
        );
        return this.#cache.getMany('id', numericIds, (missing, primary) =>
            this.#readBy('id', missing, primary),
        );
    }

    /** {@link getByIds}, by uuid. */
    async getByUuids(uuids: string[]): Promise<Map<string, UserRow>> {
        const stringUuids = (Array.isArray(uuids) ? uuids : []).filter(
            (uuid): uuid is string => typeof uuid === 'string',
        );
        return this.#cache.getMany('uuid', stringUuids, (missing, primary) =>
            this.#readBy('uuid', missing, primary),
        );
    }

    /** Whether an account with this uuid exists, from the primary, uncached. */
    async existsByUuidOnPrimary(uuid: string): Promise<boolean> {
        if (!uuid || typeof uuid !== 'string') return false;
        const rows = await this.clients.db.pread(
            'SELECT 1 AS found FROM `user` WHERE `uuid` = ? LIMIT 1',
            [uuid],
        );
        return rows.length > 0;
    }

    /** `getByIds` from the primary, uncached: for a row a replica may lack. */
    async getByIdsFromPrimary(ids: number[]): Promise<Map<number, UserRow>> {
        const users = await this.#readBy('id', [...new Set(ids)], true);
        return new Map(users.map((user) => [Number(user.id), user]));
    }

    async #readBy(
        column: 'id' | 'uuid',
        values: Array<number | string>,
        primary: boolean,
    ): Promise<UserRow[]> {
        const users: UserRow[] = [];
        for (const batch of chunk(values, BULK_QUERY_CHUNK_SIZE)) {
            const placeholders = batch.map(() => '?').join(', ');
            const sql = `SELECT * FROM \`user\` WHERE \`${column}\` IN (${placeholders})`;
            const rows = (
                primary
                    ? await this.clients.db.pread(sql, batch)
                    : await this.clients.db.tryHardRead(sql, batch, {
                          race: false,
                      })
            ) as Array<Record<string, unknown>>;
            for (const row of rows) users.push(this.#normalizeRow(row));
        }
        return users;
    }

    /**
     * Look up a user by the canonical `clean_email` column. Used by signup and
     * OIDC link flows to collapse gmail-style aliases (`foo.bar+tag@…`) to the
     * same account.
     *
     * Not cached — `clean_email` isn't an identifying property and callers use
     * this for duplicate detection at write time, which needs fresh reads.
     * Rehydrates through `getById` so the caller gets a normalized row (and
     * warms the id-keyed cache for subsequent reads).
     */
    async getByCleanEmail(
        cleanEmailValue: string,
        opts: { force?: boolean } = {},
    ): Promise<UserRow | null> {
        if (!cleanEmailValue || typeof cleanEmailValue !== 'string')
            return null;
        if (!fitsUserColumn('clean_email', cleanEmailValue)) return null;
        const sql = `SELECT \`id\`, \`clean_email\` FROM \`user\` WHERE \`clean_email\` = ? ${EMAIL_OWNER_ORDER} LIMIT 1`;
        const rows = (await (opts.force
            ? this.clients.db.pread(sql, [cleanEmailValue])
            : this.clients.db.tryHardRead(sql, [cleanEmailValue]))) as Array<{
            id: number;
            clean_email: string | null;
        }>;
        const row = rows[0];
        if (!row || !isSameAddress(row.clean_email, cleanEmailValue))
            return null;
        return this.getById(row.id as number, opts);
    }

    /**
     * The account a billing customer id is recorded on. Not cached: the column
     * isn't an identifying property. `force` reads the primary.
     */
    async getByStripeCustomerId(
        customerId: string,
        opts: { force?: boolean; excludeUserId?: number } = {},
    ): Promise<UserRow | null> {
        if (!customerId || typeof customerId !== 'string') return null;
        const exclude = opts.excludeUserId !== undefined;
        const sql =
            'SELECT * FROM `user` WHERE `stripe_customer_id` = ?' +
            (exclude ? ' AND `id` <> ?' : '') +
            ' LIMIT 1';
        const params = exclude
            ? [customerId, opts.excludeUserId]
            : [customerId];
        const rows = await (opts.force
            ? this.clients.db.pread(sql, params)
            : this.clients.db.tryHardRead(sql, params));
        return rows[0] ? this.#normalizeRow(rows[0]) : null;
    }

    /**
     * Resolve whoever currently holds an address, matching the raw `email`
     * column first and falling back to the canonical `clean_email` so
     * gmail-style aliases (`foo.bar+tag@gmail.com` vs `foobar@gmail.com`)
     * collapse to the same account.
     *
     * This is the single duplicate-detection lookup for every write path that
     * attaches an address to a row (signup, save-account, change-email, OIDC,
     * admin provisioning). Callers decide what to do with the hit: a row that
     * is confirmed or holds a password owns the address and blocks the write;
     * an unconfirmed password-less row is a placeholder the caller may claim.
     *
     * Pass `force` to read the primary. Every caller doing a last-moment
     * re-check before an insert must, or it re-reads the same stale snapshot
     * the first check saw.
     */
    async findEmailOwner(
        email: string,
        opts: { force?: boolean } = {},
    ): Promise<UserRow | null> {
        if (!email || typeof email !== 'string') return null;
        const direct = await this.getByEmail(email, { force: opts.force });
        if (direct) return direct;
        return this.getByCleanEmail(cleanEmail(email), opts);
    }

    /**
     * Count accounts other than `excludeUserId` whose confirmed `phone` equals
     * this number. Backs the cap on live accounts per phone number (the row is
     * deleted with the account, so this only counts accounts that still exist —
     * recycling velocity is rate-limited separately by the abuse policy's KV
     * log).
     *
     * Not cached — like `getByCleanEmail`, callers use this for duplicate
     * detection at write time, which needs fresh reads.
     */
    async countOthersByPhone(
        phone: string,
        excludeUserId: number,
    ): Promise<number> {
        if (!phone || typeof phone !== 'string') return 0;
        if (!fitsUserColumn('phone', phone)) return 0;
        const rows = (await this.clients.db.tryHardRead(
            'SELECT COUNT(*) AS n FROM `user` WHERE `phone` = ? AND `id` != ?',
            [phone, excludeUserId],
        )) as Array<{ n: number | string }>;
        return Number(rows[0]?.n) || 0;
    }

    /**
     * Generic property lookup. Fast-path reads redis first (cache is multi-key
     * — every identifying property points at the same serialized row). On miss,
     * falls back to DB and backfills the cache.
     *
     * `force: true` bypasses cache both on read and on replication.
     */
    async getByProperty(
        prop: UserIdProperty,
        value: unknown,
        options: { cached?: boolean; force?: boolean } = {},
    ): Promise<UserRow | null> {
        const cached = options.cached ?? true;
        const force = options.force ?? false;

        // A text column compared with a number casts the column, so `0` or
        // `true` would match unrelated rows. Only `id` takes a number.
        if (
            typeof value !== 'string' &&
            !(prop === 'id' && typeof value === 'number')
        )
            return null;

        // A value the column cannot hold matches no row, and would fail the
        // statement at MySQL.
        if (typeof value === 'string' && !fitsUserColumn(prop, value))
            return null;

        // Replication-aware read: on `force` (or a tombstoned key), go
        // straight to the primary (`pread`) to bypass replica lag for hot
        // reads (e.g., immediately after a signup). Otherwise the primary is
        // only read when the replica returns no match or fails.
        // `id`, `uuid` and `username` are UNIQUE, so at most one row matches and
        // the optimizer drops the ordering. `email` is not — multiple rows may
        // legitimately hold the same address while unconfirmed, so without an
        // explicit order the winner is whatever the storage engine hands back
        // first, and login / password recovery would resolve the same address to
        // a different account run to run. Prefer the row that owns the address.
        const sql =
            `SELECT * FROM \`user\` WHERE \`${prop}\` = ?` +
            (prop === 'email' ? ` ${EMAIL_OWNER_ORDER}` : '') +
            ' LIMIT 1';
        return this.#cache.get(
            this.#cache.key(prop, value),
            async (primary) => {
                const rows = primary
                    ? await this.clients.db.pread(sql, [value])
                    : await this.clients.db.tryHardRead(sql, [value], {
                          race: false,
                      });
                const row = rows[0];
                if (!row) return null;
                if (
                    prop === 'email' &&
                    !isSameAddress(row.email as string, String(value))
                )
                    return null;
                return this.#normalizeRow(row);
            },
            { skipRead: !cached, primary: force },
        );
    }

    // -- Writes -------------------------------------------------------

    /** Consume one recovery hash without losing a concurrent code consumption. */
    async consumeOtpRecoveryCode(
        userId: number,
        hash: string,
    ): Promise<boolean> {
        // A set contains ten codes. Retry only conflicts, always from the primary.
        for (let attempt = 0; attempt < 10; attempt++) {
            const user = await this.getById(userId, { force: true });
            const previous = user?.otp_recovery_codes;
            if (typeof previous !== 'string') return false;
            const codes = previous.split(',').filter(Boolean);
            const index = codes.indexOf(hash);
            if (index === -1) return false;
            codes.splice(index, 1);
            if (
                await this.#write(
                    userId,
                    { otp_recovery_codes: codes.join(',') },
                    this.clients.db.case({
                        mysql: 'BINARY `otp_recovery_codes` = BINARY ?',
                        otherwise: '`otp_recovery_codes` = ?',
                    }),
                    [previous],
                )
            )
                return true;
        }
        return false;
    }

    /**
     * Merge-update a user's `metadata` JSON blob. Reads current value, applies
     * `Object.assign` semantics, and writes back. Invalidates every cache key
     * pointing at this user on success.
     */
    /**
     * Create a new user row.
     *
     * Returns the created user (by id). Password must already be hashed. Pass
     * `null` for temporary users (no email, no password).
     */
    async create(
        fields: {
            username: string;
            uuid: string;
            password: string | null;
            email: string | null;
            clean_email?: string | null;
            free_storage?: number | null;
            requires_email_confirmation?: boolean;
            /**
             * Set this at insert time for accounts that are confirmed from
             * birth (an identity provider already verified the address).
             * Confirming in a follow-up `update` instead means the insert does
             * not yet own the address, so two concurrent creates both succeed
             * and only collide on the later update — past the point where the
             * caller can cleanly report a duplicate.
             */
            email_confirmed?: boolean;
            email_confirm_code?: string | null;
            email_confirm_token?: string | null;
            audit_metadata?: Record<string, unknown> | null;
            signup_ip?: string | null;
            signup_ip_forwarded?: string | null;
            signup_user_agent?: string | null;
            signup_tls_fingerprint?: string | null;
            signup_origin?: string | null;
            signup_server?: string | null;
            referrer?: string | null;
            last_activity_ts?: string | null;
            reputation?: number | null;
            phone?: string | null;
            requires_phone_verification?: boolean;
            requires_card_verification?: boolean;
            unconfirmed_change_email?: string | null;
        },
        /**
         * Accounts that never confirmed `email` lose it in the same transaction
         * as the insert, so a refused insert takes it off nobody.
         */
        { release }: { release?: { email: string; ids: number[] } } = {},
    ): Promise<UserRow> {
        assertLatin1Writable(fields as Record<string, unknown>);
        const insert: BatchEntry = {
            statement: `INSERT INTO \`user\`
            (username,
             email,
             clean_email,
             password,
             uuid,
             free_storage,
             requires_email_confirmation,
             email_confirmed,
             email_confirm_code,
             email_confirm_token,
             audit_metadata,
             signup_ip,
             signup_ip_forwarded,
             signup_user_agent,
             signup_tls_fingerprint,
             signup_origin,
             signup_server,
             referrer,
             last_activity_ts,
             reputation,
             phone,
             requires_phone_verification,
             requires_card_verification,
             unconfirmed_change_email)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${this.clients.db.returningIdClause()}`,
            values: [
                fields.username,
                fields.email,
                fields.clean_email ?? null,
                fields.password,
                fields.uuid,
                fields.free_storage ?? null,
                this.clients.db.booleanValue(
                    Boolean(fields.requires_email_confirmation),
                ),
                this.clients.db.booleanValue(Boolean(fields.email_confirmed)),
                fields.email_confirm_code ?? null,
                fields.email_confirm_token ?? null,
                fields.audit_metadata
                    ? JSON.stringify(fields.audit_metadata)
                    : null,
                fields.signup_ip ?? null,
                fields.signup_ip_forwarded ?? null,
                fields.signup_user_agent ?? null,
                fields.signup_tls_fingerprint ?? null,
                fields.signup_origin ?? null,
                fields.signup_server ?? null,
                fields.referrer ?? null,
                fields.last_activity_ts ?? null,
                // Default matches the DB column default + v2's STARTING_REPUTATION.
                fields.reputation ?? 100,
                fields.phone ?? null,
                this.clients.db.booleanValue(
                    Boolean(fields.requires_phone_verification),
                ),
                this.clients.db.booleanValue(
                    Boolean(fields.requires_card_verification),
                ),
                fields.unconfirmed_change_email ?? null,
            ],
        };
        const clears = release?.ids.length
            ? await this.#prepareClears(release.email, release.ids)
            : [];
        let result;
        if (clears.length === 0) {
            result = await this.clients.db.write(
                insert.statement,
                insert.values,
            );
        } else {
            const results = await this.#batchWriteRetrying([
                ...clears.map(({ entry }) => entry),
                insert,
            ]);
            await this.#finishClears(clears, results);
            result = results.at(-1);
        }

        const insertId = (result as unknown as { insertId?: number }).insertId;
        if (!insertId)
            throw new Error('Failed to create user — no insertId returned');

        // A reused username/address retires its predecessor's tombstone.
        await this.#cache.clearTombstones({
            id: insertId,
            uuid: fields.uuid,
            username: fields.username,
            email: fields.email,
        } as UserRow);
        const user = await this.getById(insertId, { force: true });
        if (!user) throw new Error('Failed to fetch created user');
        return user;
    }

    /**
     * Update arbitrary user fields by id. Invalidates cache on write.
     *
     * Only pass whitelisted columns — this uses string interpolation for column
     * names for ergonomic call sites. Never take column names from request
     * bodies.
     */
    async update(userId: number, patch: Record<string, unknown>): Promise<void>;
    /** The row as written, or null when the recovery token no longer matched. */
    async update(
        userId: number,
        patch: Record<string, unknown>,
        options: { expectedRecoveryToken: string },
    ): Promise<UserRow | null>;
    async update(
        userId: number,
        patch: Record<string, unknown>,
        { expectedRecoveryToken }: { expectedRecoveryToken?: string } = {},
    ): Promise<UserRow | null | void> {
        if (expectedRecoveryToken === undefined) {
            await this.#write(userId, patch);
            return;
        }
        const fresh = await this.#writeAndRead(
            userId,
            patch,
            '`pass_recovery_token` = ?',
            [expectedRecoveryToken],
        );
        return fresh || null;
    }

    /** The password hash on the primary, past every cache; null for none. */
    async passwordFromPrimary(userId: number): Promise<string | null> {
        const [row] = (await this.clients.db.pread(
            'SELECT `password` FROM `user` WHERE `id` = ? LIMIT 1',
            [userId],
        )) as { password: string | null }[];
        return row?.password ?? null;
    }

    /**
     * Writes `patch` only while the password is still `expected` (null for
     * none): a credential changed by anything else since stays. False then.
     */
    async replacePassword(
        userId: number,
        expected: string | null,
        patch: Record<string, unknown>,
    ): Promise<boolean> {
        return expected === null
            ? this.#write(userId, patch, '`password` IS NULL')
            : this.#write(userId, patch, '`password` = ?', [expected]);
    }

    /**
     * Convert an unconfirmed, password-less placeholder row — the
     * admin-provisioned pre-registration a signup claims instead of inserting a
     * new row.
     *
     * The guard is the whole point. Two signups can both read the row as
     * claimable, and an unguarded `UPDATE` lets the second overwrite the first:
     * the row ends up with the second signup's username and password while the
     * first was already handed a session for it. The unique index cannot catch
     * that — the row already existed, so nothing is inserted and no address
     * changes hands.
     *
     * Returns false when someone claimed the row in between, or it no longer
     * holds `email`, which the caller reports as a duplicate address.
     * `releaseIds` lose the address in the same transaction.
     */
    async claimPlaceholder(
        userId: number,
        email: string,
        patch: Record<string, unknown>,
        releaseIds: number[] = [],
    ): Promise<boolean> {
        const unclaimed =
            '`password` IS NULL AND `email_confirmed` = ' +
            this.clients.db.booleanLiteral(false) +
            ' AND (`email` = ? OR `clean_email` = ?)';
        return this.#takeEmail(email, releaseIds, userId, patch, unclaimed, [
            email,
            cleanEmail(email),
        ]);
    }

    /**
     * Clears `email` off the accounts in `releaseIds` that never confirmed it
     * and writes `patch` to `userId`, in one transaction: a write the database
     * refuses (the owned-email index, a taken username) takes the address off
     * nobody. With `onlyIfNoEmail`, nothing is written unless `userId` has no
     * address, and with `onlyIfTemporary`, unless it has no password either;
     * false then.
     */
    async takeEmail(
        email: string,
        releaseIds: number[],
        userId: number,
        patch: Record<string, unknown>,
        {
            onlyIfNoEmail = false,
            onlyIfTemporary = false,
        }: { onlyIfNoEmail?: boolean; onlyIfTemporary?: boolean } = {},
    ): Promise<boolean> {
        const guards = [
            ...(onlyIfNoEmail || onlyIfTemporary ? ['`email` IS NULL'] : []),
            ...(onlyIfTemporary ? ['`password` IS NULL'] : []),
        ];
        return this.#takeEmail(
            email,
            releaseIds,
            userId,
            patch,
            guards.join(' AND ') || undefined,
        );
    }

    /**
     * Writes `patch`, which holds a new confirmation code, only while `email`
     * is still the account's address: a code confirms whatever address the
     * account has. False when the address changed.
     */
    async setConfirmCodeIfCurrent(
        userId: number,
        email: string,
        patch: { email_confirm_code: string } & Record<string, unknown>,
    ): Promise<boolean> {
        return this.#write(userId, patch, '`email` = ?', [email]);
    }

    /**
     * `takeEmail`, with `guard` required of `userId` by the write and each
     * clear.
     */
    async #takeEmail(
        email: string,
        releaseIds: number[],
        userId: number,
        patch: Record<string, unknown>,
        guard?: string,
        guardValues: unknown[] = [],
    ): Promise<boolean> {
        if (releaseIds.length === 0)
            return this.#write(userId, patch, guard, guardValues);
        const [clears, write] = await Promise.all([
            this.#prepareClears(
                email,
                releaseIds,
                guard ? { userId, guard, guardValues } : undefined,
            ),
            this.#prepareUpdate(userId, patch, guard, guardValues),
        ]);
        if (write === false) return false;
        // Every row this writes is locked first, one by one in ascending id
        // order, so two takers releasing each other's rows wait instead of
        // deadlocking. The acquiring row then stays as the clears' guard saw it.
        const locks: BatchEntry[] = lockOrder([
            userId,
            ...clears.map(({ id }) => id),
        ]).map((id) => ({
            statement: 'UPDATE `user` SET `id` = `id` WHERE `id` = ?',
            values: [id],
        }));
        const results = (
            await this.#batchWriteRetrying([
                ...locks,
                ...clears.map(({ entry }) => entry),
                ...(write ? [write.entry] : []),
            ])
        ).slice(locks.length);
        await this.#finishClears(clears, results);
        if (!write) return true;
        const acquired = Boolean(results.at(-1)?.anyRowsAffected);
        if (write.guarded && !acquired) return false;
        await this.#finishUpdate(userId, patch, write);
        return true;
    }

    /**
     * The guarded clears of `email` off `ids`, for one transaction. With
     * `acquirer`, a clear runs only while the acquiring row meets its guard.
     */
    async #prepareClears(
        email: string,
        ids: number[],
        acquirer?: { userId: number; guard: string; guardValues: unknown[] },
    ): Promise<PreparedClear[]> {
        let unconfirmed =
            '`email` IS NOT NULL AND `email_confirmed` = ' +
            this.clients.db.booleanLiteral(false) +
            ' AND (`email` = ? OR `clean_email` = ?)';
        const values: unknown[] = [email, cleanEmail(email)];
        if (acquirer) {
            // The aggregate keeps MySQL from merging the derived table, which
            // it refuses to read from the table being updated.
            unconfirmed +=
                ' AND (SELECT `n` FROM (SELECT COUNT(*) AS `n` FROM `user`' +
                ` WHERE \`id\` = ? AND (${acquirer.guard})) AS \`acquirer\`) = 1`;
            values.push(acquirer.userId, ...acquirer.guardValues);
        }
        const prepared = await Promise.all(
            lockOrder(ids).map(async (id) => ({
                id,
                write: await this.#prepareUpdate(
                    id,
                    CLEARED_EMAIL,
                    unconfirmed,
                    values,
                ),
            })),
        );
        return prepared.flatMap(({ id, write }) =>
            write ? [{ id, ...write }] : [],
        );
    }

    /**
     * `batchWrite` with its lock conflicts retried; one that persists answers
     * as an address that changed meanwhile.
     */
    async #batchWriteRetrying(entries: BatchEntry[]): Promise<WriteResult[]> {
        try {
            return await this.clients.db.batchWrite(entries, {
                retryLockConflicts: true,
            });
        } catch (e) {
            if (!isRolledBackError(e)) throw e;
            throw new HttpError(409, 'The email address changed. Try again.', {
                legacyCode: 'conflict',
            });
        }
    }

    async #finishClears(
        clears: PreparedClear[],
        results: { anyRowsAffected: boolean }[],
    ): Promise<void> {
        await Promise.all(
            clears.map((clear, i) =>
                results[i]?.anyRowsAffected
                    ? this.#finishUpdate(clear.id, CLEARED_EMAIL, clear)
                    : null,
            ),
        );
    }

    /**
     * Confirm `email` on the account while it is still the account's address;
     * `releaseIds` lose the address in its transaction, and `dropPassword`
     * removes the password in the same write. False when the address changed.
     */
    async confirmEmailIfCurrent(
        userId: number,
        email: string,
        {
            dropPassword = false,
            releaseIds = [],
        }: { dropPassword?: boolean; releaseIds?: number[] } = {},
    ): Promise<boolean> {
        return this.#takeEmail(
            email,
            releaseIds,
            userId,
            {
                ...(dropPassword ? WITHOUT_PASSWORD : {}),
                email_confirmed: true,
                requires_email_confirmation: false,
                email_confirm_code: null,
                email_confirm_token: null,
            },
            '`email` = ?',
            [email],
        );
    }

    /**
     * Suspend the account as being deleted, only while it still has `uuid` and
     * `password`: whoever created it can then delete it knowing nobody else
     * took it over. False when it changed.
     */
    async markForDeletion(
        userId: number,
        expected: { uuid: string; password: string | null },
    ): Promise<boolean> {
        return this.#write(
            userId,
            {
                suspended: true,
                suspended_at: Math.floor(Date.now() / 1000),
                suspended_reason: PENDING_DELETION_REASON,
            },
            expected.password === null
                ? '`uuid` = ? AND `password` IS NULL'
                : '`uuid` = ? AND `password` = ?',
            expected.password === null
                ? [expected.uuid]
                : [expected.uuid, expected.password],
        );
    }

    /**
     * Replaces a pending address while the account has no confirmed address.
     * Never turns a confirmed account without a password into one a signup
     * could claim.
     */
    async retargetUnconfirmedEmail(
        userId: number,
        {
            email,
            cleanEmail,
            code,
            token,
        }: {
            email: string | null;
            cleanEmail: string | null;
            code: string | null;
            token: string | null;
        },
    ): Promise<boolean> {
        const no = this.clients.db.booleanLiteral(false);
        const unconfirmed =
            `(\`email\` IS NULL OR \`email\` = '' OR \`email_confirmed\` = ${no})` +
            ` AND (\`password\` IS NOT NULL OR \`email_confirmed\` = ${no})`;
        return this.#write(
            userId,
            {
                email,
                clean_email: cleanEmail,
                requires_email_confirmation: Boolean(code),
                email_confirmed: false,
                email_confirm_code: code,
                email_confirm_token: token,
            },
            unconfirmed,
        );
    }

    /**
     * Assign a referral code to an account that doesn't have one yet.
     *
     * Two guards, for two different races:
     *
     * - `referral_code IS NULL` — two concurrent requests for one account's code
     *   each mint a candidate, and an unguarded write would let the second
     *   replace the first. The account's code is a value it shares with other
     *   people, so it has to be write-once: a code that changes after being
     *   shared silently stops crediting anyone. Returns false to the loser,
     *   which then reads the winner's code.
     * - The unique index on the column, which surfaces as a thrown unique
     *   violation when two accounts happen to mint the same code. Callers
     *   distinguish the two: false means "someone already set yours", a throw
     *   means "pick a different code and retry".
     */
    async claimReferralCode(userId: number, code: string): Promise<boolean> {
        return this.#write(
            userId,
            { referral_code: code },
            '`referral_code` IS NULL',
        );
    }

    /**
     * Record the account's billing customer id only while it has none, so a
     * later one can't replace the first. True when it wrote.
     */
    async setStripeCustomerIdIfUnset(
        userUuid: string,
        customerId: string,
    ): Promise<boolean> {
        const user = await this.getByUuid(userUuid);
        if (!user) return false;
        return this.#write(
            user.id,
            { stripe_customer_id: customerId },
            "(`stripe_customer_id` IS NULL OR `stripe_customer_id` = '')",
        );
    }

    /**
     * Puts `previous` back while the row still holds `written`, so a change
     * made meanwhile stands. True when it wrote.
     */
    async revertStripeCustomerId(
        userId: number,
        written: string,
        previous: string | null,
    ): Promise<boolean> {
        return this.#write(
            userId,
            { stripe_customer_id: previous },
            '`stripe_customer_id` = ?',
            [written],
        );
    }

    /**
     * Suspends an account that is active or held by a suspension in
     * `replaceable`, in one guarded write that emits `user.suspended`. False
     * when it is suspended otherwise, so overlapping batches suspend it once.
     * See {@link GuardedWrite} for the rest.
     */
    async claimSuspension(
        userId: number,
        {
            reason,
            replaceable = [],
            onlyIf,
            ...withWrite
        }: {
            reason: string;
            replaceable?: readonly string[];
        } & GuardedWrite,
    ): Promise<boolean> {
        const db = this.clients.db;
        const replaced = replaceable.length
            ? ` OR \`suspended_reason\` IN (${replaceable.map(() => '?').join(', ')})`
            : '';
        return this.#write(
            userId,
            {
                suspended: true,
                suspended_at: Math.floor(Date.now() / 1000),
                suspended_reason: reason,
            },
            `(\`suspended\` IS NULL OR \`suspended\` = ${db.booleanLiteral(false)}${replaced})` +
                (onlyIf ? ` AND (${onlyIf.sql})` : ''),
            [...replaceable, ...(onlyIf?.values ?? [])],
            withWrite,
        );
    }

    /**
     * Flips the developer incentive approval only if it differs (unset reads as
     * false), so two concurrent flips change it once. True when it wrote.
     */
    async setDevIncentiveApproval(
        userId: number,
        approved: boolean,
    ): Promise<boolean> {
        const db = this.clients.db;
        const column = '`dev_approved_for_incentive_program`';
        return this.#write(
            userId,
            { dev_approved_for_incentive_program: approved },
            approved
                ? `(${column} IS NULL OR ${column} = ${db.booleanLiteral(false)})`
                : `${column} = ${db.booleanLiteral(true)}`,
        );
    }

    /**
     * Cache-aware write path. `guard` is extra SQL ANDed into the WHERE clause;
     * a guarded write reports false when it matches no row.
     */
    async #write(
        userId: number,
        patch: Record<string, unknown>,
        guard?: string,
        guardValues: unknown[] = [],
        withWrite?: Omit<GuardedWrite, 'onlyIf'>,
    ): Promise<boolean> {
        const fresh = await this.#writeAndRead(
            userId,
            patch,
            guard,
            guardValues,
            withWrite,
        );
        return fresh !== false;
    }

    /**
     * {@link #write} that answers with the primary's row after the write instead
     * of true: null when nothing was written or no row came back.
     */
    async #writeAndRead(
        userId: number,
        patch: Record<string, unknown>,
        guard?: string,
        guardValues: unknown[] = [],
        withWrite?: Omit<GuardedWrite, 'onlyIf'>,
    ): Promise<UserRow | null | false> {
        const prepared = await this.#prepareUpdate(
            userId,
            patch,
            guard,
            guardValues,
        );
        if (prepared === false) return false;
        if (!prepared) return null;
        const result = await this.#runGuarded(
            prepared.entry,
            userId,
            prepared.where,
            withWrite,
        );
        // Nothing was written, so there are no cache keys to retire.
        if (prepared.guarded && !result.anyRowsAffected) return false;
        return this.#finishUpdate(userId, patch, prepared);
    }

    /**
     * The UPDATE a write sends, and what its cache work needs. Null for an
     * empty patch; false when an account being deleted refuses a guarded one.
     */
    async #prepareUpdate(
        userId: number,
        patch: Record<string, unknown>,
        guard?: string,
        guardValues: unknown[] = [],
    ): Promise<
        | {
              entry: BatchEntry;
              where: { sql: string; values: readonly unknown[] };
              guarded: boolean;
              before: UserRow | null;
              touchesSecurity: boolean;
          }
        | null
        | false
    > {
        const dbPatch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(patch)) {
            dbPatch[key] =
                USER_BOOLEAN_COLUMNS.has(key) &&
                value !== null &&
                value !== undefined
                    ? this.clients.db.booleanValue(Boolean(value))
                    : value;
        }

        const keys = Object.keys(dbPatch);
        if (keys.length === 0) return null;

        assertLatin1Writable(dbPatch);

        const setClause = keys.map((k) => `\`${k}\` = ?`).join(', ');
        const values = keys.map((k) => dbPatch[k]);

        // Identifying columns are themselves cache keys, so changing one
        // leaves the old key holding a full copy of the pre-update row.
        // Snapshot the row first so the keys this write retires can be
        // dropped: otherwise a replaced email keeps resolving to the account
        // for the rest of the TTL, and login and password recovery accept it
        // as if it were still the account's address.
        const touchesIdentity = keys.some((k) =>
            (USER_ID_PROPERTIES as readonly string[]).includes(k),
        );
        const touchesSecurity =
            touchesIdentity ||
            keys.some((key) =>
                [
                    'password',
                    'suspended',
                    'email_confirmed',
                    'requires_password_change',
                    'temp_password_expires_at',
                    'otp_enabled',
                    'otp_secret',
                    'otp_recovery_codes',
                ].includes(key),
            );
        const before = touchesIdentity
            ? await this.getByProperty('id', userId, { force: true })
            : null;

        // An account waiting to be deleted stays suspended: nothing may lift
        // or relabel that, or the teardown would run under a usable account.
        const callerGuarded = Boolean(guard);
        const touchesSuspension =
            keys.some((key) => SUSPENSION_COLUMNS.includes(key)) &&
            dbPatch.suspended_reason !== PENDING_DELETION_REASON;
        if (touchesSuspension) {
            const current =
                before ??
                (await this.getByProperty('id', userId, { force: true }));
            if (current?.suspended_reason === PENDING_DELETION_REASON) {
                if (guard) return false;
                throw new HttpError(409, 'Account is being deleted', {
                    legacyCode: 'conflict',
                });
            }
            guard = [guard, NOT_PENDING_DELETION].filter(Boolean).join(' AND ');
        }

        const where = {
            sql: '`id` = ?' + (guard ? ` AND ${guard}` : ''),
            values: [userId, ...guardValues],
        };
        return {
            entry: {
                statement: `UPDATE \`user\` SET ${setClause} WHERE ${where.sql}`,
                values: [...values, ...where.values],
            },
            where,
            guarded: callerGuarded,
            before,
            touchesSecurity,
        };
    }

    /** The cache work and announcements after a write that went through. */
    async #finishUpdate(
        userId: number,
        patch: Record<string, unknown>,
        {
            before,
            touchesSecurity,
        }: { before: UserRow | null; touchesSecurity: boolean },
    ): Promise<UserRow | null> {
        const fresh = await this.getByProperty('id', userId, { force: true });

        if (before) {
            // Compare against the keys the refresh below will actually write,
            // not every key the fresh row could be found by: a row that just
            // stopped owning its address keeps the address in its key list but
            // no longer gets cached under it, and the old value would survive.
            const live = new Set(fresh ? this.#cacheKeysToWrite(fresh) : []);
            const retired = this.#cache
                .keysFor(before)
                .filter((key) => !live.has(key));
            if (retired.length > 0) {
                await this.publishCacheKeys({ keys: retired, broadcast: true });
            }
        }

        if (touchesSecurity) {
            await this.tombstoneCacheKeys([
                ...new Set([
                    this.#cache.key('id', userId),
                    ...(before ? this.#cacheKeysToWrite(before) : []),
                    ...(fresh ? this.#cacheKeysToWrite(fresh) : []),
                ]),
            ]);
        } else if (fresh) {
            await this.#cache.refresh(fresh);
        } else {
            await this.invalidateById(userId);
        }
        if (Object.hasOwn(patch, 'suspended')) {
            this.clients.event.emit(
                patch.suspended ? 'user.suspended' : 'user.unsuspended',
                { userId },
                {},
            );
        }
        // Every write naming a username announces it, unchanged or not:
        // comparing reads would miss a concurrent rename.
        if (Object.hasOwn(patch, 'username') && fresh) {
            this.clients.event.emit(
                'user.username-changed',
                {
                    user_id: userId,
                    old_username: (before ?? fresh).username,
                    new_username: String(patch.username),
                },
                {},
            );
        }
        return fresh;
    }

    /**
     * Runs `update`, alone or with `withWrite`'s locks and record in one
     * transaction: the record runs first, on the same condition, with the
     * account's row locked, so it lands exactly when the update does.
     */
    async #runGuarded(
        update: BatchEntry,
        userId: number,
        where: { sql: string; values: readonly unknown[] },
        withWrite?: Omit<GuardedWrite, 'onlyIf'>,
    ) {
        const lockFirst = withWrite?.lockFirst ?? [];
        const record = withWrite?.recordIfWritten;
        if (!lockFirst.length && !record) {
            return this.clients.db.write(
                update.statement,
                update.values as unknown[],
            );
        }
        const results = await this.clients.db.batchWrite(
            [
                ...lockFirst,
                ...(record
                    ? [
                          {
                              statement:
                                  'UPDATE `user` SET `suspended` = `suspended` WHERE `id` = ?',
                              values: [userId],
                          },
                          record(where),
                      ]
                    : []),
                update,
            ],
            { singleRoundTrip: true },
        );
        return results.at(-1)!;
    }

    /**
     * Sets metadata flag `key` on an account suspended for a reason other than
     * `exceptReason` (and not waiting for deletion) that doesn't have it yet.
     * True when it did.
     */
    async holdSuspension(
        userId: number,
        key: string,
        {
            exceptReason,
            onlyIf,
            ...withWrite
        }: { exceptReason: string } & GuardedWrite,
    ): Promise<boolean> {
        if (!/^[A-Za-z0-9_]+$/.test(key)) {
            throw new Error(`invalid metadata key: ${key}`);
        }
        const db = this.clients.db;
        const { set, params } = this.#metadataSet([[key, true]]);
        const unset = db.case({
            mysql: `COALESCE(JSON_CONTAINS(\`metadata\`, 'true', '$."${key}"'), 0) = 0`,
            postgres: `COALESCE(\`metadata\` -> '${key}', 'null'::jsonb) <> 'true'::jsonb`,
            otherwise: `COALESCE(json_extract(\`metadata\`, '$."${key}"'), 0) <> 1`,
        });
        const where = {
            sql:
                `\`id\` = ? AND \`suspended\` = ${db.booleanLiteral(true)} AND ${NOT_PENDING_DELETION}` +
                ` AND (\`suspended_reason\` IS NULL OR \`suspended_reason\` <> ?) AND ${unset}` +
                (onlyIf ? ` AND (${onlyIf.sql})` : ''),
            values: [userId, exceptReason, ...(onlyIf?.values ?? [])],
        };
        const result = await this.#runGuarded(
            {
                statement: `UPDATE \`user\` SET \`metadata\` = ${set} WHERE ${where.sql}`,
                values: [...params, ...where.values],
            },
            userId,
            where,
            withWrite,
        );
        await this.#refreshFromPrimary(userId);
        return Boolean(result.anyRowsAffected);
    }

    /** A `SET metadata = ...` expression merging `entries`, with its values. */
    #metadataSet(entries: Array<[string, unknown]>): {
        set: string;
        params: unknown[];
    } {
        const db = this.clients.db;
        const pair = db.case({
            mysql: '?, CAST(? AS JSON)',
            postgres: '?::text, ?::jsonb',
            otherwise: '?, json(?)',
        });
        const pairs = entries.map(() => pair).join(', ');
        const set = db.case({
            mysql: `JSON_SET(COALESCE(\`metadata\`, JSON_OBJECT()), ${pairs})`,
            postgres: `COALESCE(\`metadata\`, '{}'::jsonb) || jsonb_build_object(${pairs})`,
            otherwise: `json_set(COALESCE(\`metadata\`, '{}'), ${pairs})`,
        });
        const params = entries.flatMap(([key, value]) => [
            db.case({ postgres: key, otherwise: `$."${key}"` }),
            JSON.stringify(value),
        ]);
        return { set, params };
    }

    async #refreshFromPrimary(userId: number): Promise<void> {
        const [row] = (await this.clients.db.pread(
            'SELECT * FROM `user` WHERE `id` = ?',
            [userId],
        )) as Array<Record<string, unknown>>;
        if (row) await this.#cache.refresh(this.#normalizeRow(row));
    }

    /**
     * Merge `patch` into the user's `metadata` in one statement, so a
     * concurrent merge of other keys is kept. Refreshes the cached row from the
     * primary.
     */
    async updateMetadata(
        userId: number,
        patch: Record<string, unknown>,
    ): Promise<void> {
        const entries = Object.entries(patch).filter(
            ([, value]) => value !== undefined,
        );
        if (entries.length === 0) return;
        for (const [key] of entries) {
            if (/["\\]/.test(key)) {
                throw new Error(`invalid metadata key: ${key}`);
            }
        }
        const { set, params } = this.#metadataSet(entries);
        await this.clients.db.write(
            `UPDATE \`user\` SET \`metadata\` = ${set} WHERE \`id\` = ?`,
            [...params, userId],
        );
        await this.#refreshFromPrimary(userId);
    }

    /** Single-key form of `updateMetadata`. */
    async setMetadataKey(
        userId: number,
        key: string,
        value: string | number | boolean | null,
    ): Promise<void> {
        await this.updateMetadata(userId, { [key]: value });
    }

    /**
     * Move `last_activity_ts` forward to `ts` (a SQL timestamp string), never
     * back. Left out of the cache: a few minutes' drift there doesn't matter.
     */
    async touchLastActivity(userId: number, ts: string): Promise<void> {
        await this.clients.db.write(
            'UPDATE `user` SET `last_activity_ts` = ? WHERE `id` = ? AND (`last_activity_ts` IS NULL OR `last_activity_ts` < ?)',
            [ts, userId, ts],
        );
    }

    /**
     * Every account but `exceptUserId` holding `email` or another spelling of
     * it, by raw and canonical address. From the primary: callers are about to
     * take the address, and one row can hide another from `findEmailOwner`.
     * Refuses the address as in use when there are too many to list.
     */
    async listEmailHolders(
        email: string,
        exceptUserId: number | null = null,
    ): Promise<UserRow[]> {
        if (!email || typeof email !== 'string') return [];
        const canonical = cleanEmail(email);
        if (
            !fitsUserColumn('email', email) ||
            !fitsUserColumn('clean_email', canonical)
        )
            return [];
        const rows = (await this.clients.db.pread(
            'SELECT * FROM `user` WHERE `id` != ? AND (`email` = ? OR `clean_email` = ?) ' +
                `ORDER BY \`id\` ASC LIMIT ${EMAIL_HOLDERS_LIMIT}`,
            [exceptUserId ?? 0, email, canonical],
        )) as Array<Record<string, unknown>>;
        // A partial list can't decide who may take the address.
        if (rows.length >= EMAIL_HOLDERS_LIMIT) {
            throw new HttpError(400, 'This email is already in use.', {
                legacyCode: 'email_already_in_use' as never,
            });
        }
        // The collation also matches accent variants, which are other addresses.
        return rows
            .filter(
                (row) =>
                    isSameAddress(row.email as string | null, email) ||
                    isSameAddress(row.clean_email as string | null, canonical),
            )
            .map((row) => this.#normalizeRow(row));
    }

    async invalidate(user: UserRow): Promise<void> {
        await this.#cache.invalidate(user);
    }

    /** Invalidate by id — fetches the cached row first so we know all its keys. */
    async invalidateById(id: number): Promise<void> {
        const cached = await this.#cache.read(this.#cache.key('id', id));
        if (cached) await this.invalidate(cached);
    }

    /**
     * Invalidate a deleted row; pass it as read _before_ the delete. Only the
     * keys it owned are tombstoned: an unconfirmed address may be held by
     * several rows, and the owner still needs to be cacheable.
     */
    async markDeleted(user: UserRow): Promise<void> {
        await this.#cache.markDeleted(user);
    }

    /**
     * `markDeleted` for a row we only know by id; the stale copy names its
     * keys.
     */
    async markDeletedById(id: number): Promise<void> {
        const idKey = this.#cache.key('id', id);
        const cached = await this.#cache.read(idKey);
        if (cached) return this.markDeleted(cached);
        // No cached copy to name the rest, but the id key is always this row's.
        await this.tombstoneCacheKeys([idKey]);
    }

    /**
     * Delete the row and tombstone its cache keys. `row`, read before the
     * delete, names every key; without it the cached copy does.
     */
    async deleteById(id: number, row?: UserRow | null): Promise<void> {
        await this.clients.db.write('DELETE FROM `user` WHERE `id` = ?', [id]);
        if (row) await this.markDeleted(row);
        else await this.markDeletedById(id);
    }

    // -- Internals ----------------------------------------------------

    /**
     * The subset of the row's cache keys that may point _at_ this row. Same
     * keys, minus the address when the row doesn't own it: several rows may
     * hold one address, and `EMAIL_OWNER_ORDER` makes SQL resolve it to the
     * owner. Caching a placeholder under the address would shadow that for the
     * whole TTL, and login and password recovery both resolve an address
     * through the cache.
     *
     * Invalidation deliberately keeps using the full set, so a key written
     * while the row still owned the address is never orphaned.
     */
    #cacheKeysToWrite(user: UserRow): string[] {
        const keys = this.#cache.keysFor(user);
        if (user.email_confirmed || user.password != null) return keys;
        const addressKey = this.#cache.key('email', user.email);
        return keys.filter((key) => key !== addressKey);
    }

    /**
     * Coerce raw DB row values into consistent JS types. MySQL returns
     * BOOLEAN/TINYINT as 0|1; SQLite returns INTEGER. JSON columns come as
     * strings on SQLite, parsed objects on MySQL.
     */
    #normalizeRow(row: Record<string, unknown>): UserRow {
        const asBool = (v: unknown): boolean | undefined => {
            if (v === null || v === undefined) return undefined;
            if (typeof v === 'boolean') return v;
            if (typeof v === 'number') return v !== 0;
            if (typeof v === 'string')
                return v !== '0' && v.toLowerCase() !== 'false' && v !== '';
            return Boolean(v);
        };

        const metadata = this.clients.db.case<() => Record<string, unknown>>({
            mysql: () => (row.metadata as Record<string, unknown>) ?? {},
            otherwise: () => {
                if (row.metadata == null) return {};
                if (typeof row.metadata === 'object')
                    return row.metadata as Record<string, unknown>;
                try {
                    return JSON.parse(String(row.metadata));
                } catch {
                    return {};
                }
            },
        })();

        return {
            ...row,
            id: Number(row.id),
            uuid: String(row.uuid),
            username: String(row.username),
            email: row.email == null ? null : String(row.email),
            suspended: asBool(row.suspended),
            email_confirmed: asBool(row.email_confirmed),
            requires_email_confirmation: asBool(
                row.requires_email_confirmation,
            ),
            requires_phone_verification: asBool(
                row.requires_phone_verification,
            ),
            requires_card_verification: asBool(row.requires_card_verification),
            phone: row.phone == null ? null : String(row.phone),
            reputation:
                row.reputation == null ? undefined : Number(row.reputation),
            // Normalized on the way out so a code stored before the canonical
            // form was enforced still reads back as the canonical one, and the
            // cache key fanned out for it matches what a lookup asks for.
            referral_code: normalizeReferralCode(row.referral_code),
            metadata,
        };
    }
}
