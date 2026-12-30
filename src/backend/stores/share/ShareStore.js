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
import { HttpError } from '../../core/http/HttpError.js';
import { isSameAddress } from '../../util/email';
import {
    clampLimit,
    decodeCursor,
    keysetPage,
    openIdCursor,
} from '../../util/pagination';
import { fileLibraryFor } from '../../util/fileLibrary';
import { escapeLike } from '../../util/sqlLike';
import { PuterStore } from '../types';

/** Default page size for the keyset listings. */
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

/** Ids per `IN` list in `getSharedFsentryIds`; a listing can run to thousands. */
const SHARED_IDS_CHUNK_SIZE = 1000;

/** Invite rows one page of `deletePendingIssuedByApp` reads. */
const PENDING_SWEEP_PAGE_SIZE = 500;

/** Where `share_uploads` keeps what an owner sets. */
const UPLOAD_LINK_COLUMNS = {
    title: 'title',
    maxFileSize: 'max_file_size',
    maxFiles: 'max_files',
    maxTotalSize: 'max_total_size',
};

/** What a link that takes files has beyond its `share` row. */
const uploadOf = (row) => ({
    title: row.title ?? null,
    // Postgres reads a bigint back as a string.
    maxFileSize: Number(row.max_file_size),
    maxFiles: Number(row.max_files),
    maxTotalSize: Number(row.max_total_size),
    files: Number(row.files),
    bytes: Number(row.bytes),
});

/**
 * CRUD over the `share` table.
 *
 * Columns: id, uid (unique), issuer_user_id, recipient_email, holder_user_id,
 * fsentry_id, mode, data (JSON), created_at, applied_at, link_nonce,
 * expires_at.
 *
 * The table carries two related things. A row with a `holder_user_id` is an
 * **active share** — the index that makes shares listable and ties them to an
 * fsentry so they die with the file. A row without one is a **pending invite**
 * to an email that has no account yet; claiming it fills in the holder rather
 * than deleting the row, so the share stays queryable afterwards.
 *
 * Permissions remain the source of truth for access. This is the index — with
 * one exception: a row with `anyone` = 1 ("anyone with the link") has no holder
 * and no permission behind it, and is itself what the ACL reads. A link row
 * with a `link_nonce` needs no account and is the opposite: the ACL never sees
 * it, and only its token opens the node. With `anyone` = 2 that token only adds
 * files to the folder; `share_uploads` holds its limits and counts.
 */
export class ShareStore extends PuterStore {
    onServerStart() {
        // A peer region's link revokes; our own emit already applied here.
        this.clients.event.on(
            'outer.share.linksRevoked',
            async (_key, data, meta) => {
                if (!meta?.from_outside) return;
                const fsentryIds = Array.isArray(data?.fsentryIds)
                    ? data.fsentryIds.filter((id) => Number.isInteger(id))
                    : [];
                const uuids = Array.isArray(data?.uuids)
                    ? data.uuids.filter(
                          (uuid) => typeof uuid === 'string' && uuid !== '',
                      )
                    : [];
                if (fsentryIds.length === 0 && uuids.length === 0) return;
                try {
                    await this.#applyLinksRevoked(fsentryIds, uuids);
                } catch (e) {
                    console.warn(
                        '[share] remote link-revoke marker not set:',
                        e,
                    );
                }
            },
        );
    }

    // -- Reads --------------------------------------------------------

    /** Pass `primary` to read back a row just written; a replica may lag. */
    async getByUid(uid, { primary = false } = {}) {
        if (typeof uid !== 'string') return null;
        const rows = await this.#select(
            'SELECT * FROM `share` WHERE `uid` = ? LIMIT 1',
            [uid],
            primary,
        );
        return this.#normalizeRow(rows[0]) ?? null;
    }

    /**
     * Active shares held by a user, keyset-paginated. `id` is the tiebreaker,
     * so a row added mid-iteration can't shift earlier pages.
     *
     * Returns rows only; the caller hydrates fsentries (batched) and drops any
     * whose entry it can't resolve. Paths are deliberately not stored — a move
     * or rename would strand them.
     *
     * @param {number} holderUserId
     * @param {{ limit?: number; cursor?: string; groupIds?: number[] }} [opts]
     */
    async listByHolder(holderUserId, { limit, cursor, groupIds = [] } = {}) {
        const size = this.#pageSize(limit);
        const afterId = this.#afterId(cursor);
        const groups = [...new Set(groupIds)].filter(Boolean);

        // Same keyset page: `ORDER BY id` holds whatever the holder is. A
        // per-sender block deliberately does not apply here — a team share is
        // the team's, not one colleague's to withhold from another.
        const { holderClause, holderParams } = this.#holderClause(
            holderUserId,
            groups,
        );

        // One extra row tells us whether another page exists.
        const rows = await this.clients.db.read(
            `SELECT * FROM \`share\` WHERE ${holderClause} AND \`id\` > ? ` +
                'ORDER BY `id` LIMIT ?',
            [...holderParams, afterId, size + 1],
        );

        const page = keysetPage(rows, size, this.config.jwt_secret_v2);
        return {
            items: page.rows.map((r) => this.#normalizeRow(r)),
            cursor: page.cursor,
        };
    }

    /**
     * Shares a user has made, keyset-paginated on `id`: the rows they issued
     * themselves, plus the rows a manage delegate issued on a node they own —
     * which is the only place those are visible, since the permission tables
     * are keyed issuer to holder.
     *
     * Separate reads rather than one `OR`, which no index can serve. Each is a
     * range scan: the issued half on `idx_share_issuer`, the delegated half on
     * `idx_share_entry_owner`, each bounded by its limit. Unclaimed invites are
     * included (an invite is something the user sent); the legacy invite rows
     * that name no node are not.
     *
     * `appUid` narrows to one app's grants; `null` asks for the ones no app
     * issued, and omitting it asks for every app.
     *
     * @param {number} userId
     * @param {{ limit?: number; cursor?: string; appUid?: string | null }} [opts]
     */
    async listOutbound(userId, { limit, cursor, appUid } = {}) {
        const size = this.#pageSize(limit);
        const afterId = this.#afterId(cursor);
        const own = this.#appFilter(appUid);
        const open = this.#openLinkFilter(userId);

        const [issued, delegated] = await Promise.all([
            this.clients.db.read(
                'SELECT * FROM `share` WHERE `issuer_user_id` = ? AND ' +
                    '`fsentry_id` IS NOT NULL AND `id` > ?' +
                    own.sql +
                    open.sql +
                    ' ORDER BY `id` LIMIT ?',
                [userId, afterId, ...own.params, ...open.params, size + 1],
            ),
            this.clients.db.read(
                'SELECT * FROM `share` WHERE `entry_owner_user_id` = ? AND ' +
                    '`issuer_user_id` <> ? AND `id` > ?' +
                    own.sql +
                    open.sql +
                    ' ORDER BY `id` LIMIT ?',
                [
                    userId,
                    userId,
                    afterId,
                    ...own.params,
                    ...open.params,
                    size + 1,
                ],
            ),
        ]);

        // The halves are disjoint and each ordered by id, so merging them and
        // cutting at `size` is the true next page: whatever either half lost to
        // its own limit sorts after the cut and returns on the following one.
        const merged = [...issued, ...delegated].sort(
            (a, b) => Number(a.id) - Number(b.id),
        );
        const page = keysetPage(merged, size, this.config.jwt_secret_v2);
        return {
            items: await this.#withUploads(
                page.rows.map((r) => this.#normalizeRow(r)),
            ),
            cursor: page.cursor,
        };
    }

    /**
     * How many rows `listOutbound` walks, both halves counted, under the same
     * `appUid` scope.
     *
     * @param {number} userId
     * @param {{ appUid?: string | null }} [opts]
     */
    async countOutbound(userId, { appUid } = {}) {
        const own = this.#appFilter(appUid);
        const open = this.#openLinkFilter(userId);
        const [issued, delegated] = await Promise.all([
            this.clients.db.read(
                'SELECT COUNT(*) AS `count` FROM `share` WHERE ' +
                    '`issuer_user_id` = ? AND `fsentry_id` IS NOT NULL' +
                    own.sql +
                    open.sql,
                [userId, ...own.params, ...open.params],
            ),
            this.clients.db.read(
                'SELECT COUNT(*) AS `count` FROM `share` WHERE ' +
                    '`entry_owner_user_id` = ? AND `issuer_user_id` <> ?' +
                    own.sql +
                    open.sql,
                [userId, userId, ...own.params, ...open.params],
            ),
        ]);
        return Number(issued[0]?.count ?? 0) + Number(delegated[0]?.count ?? 0);
    }

    /**
     * The same outbound set folded onto the app that issued each row, keyset-
     * paginated on the app uid. Rows no app issued group under the empty
     * string, which sorts first.
     *
     * Counts are index rows, as `countOutbound` is: a grant withdrawn outside
     * the share path is still counted until its row goes.
     *
     * @param {number} userId
     * @param {{ limit?: number; cursor?: string }} [opts]
     */
    async listOutboundApps(userId, { limit, cursor } = {}) {
        const size = this.#pageSize(limit);
        const decoded = decodeCursor(cursor, 'share app cursor');
        // A cursor that decodes but names no appUid — another listing's, say —
        // is refused rather than read as page one. The no-app group is the
        // empty string, so a first page cannot seek past it.
        if (decoded !== undefined && typeof decoded.appUid !== 'string') {
            throw new HttpError(400, 'invalid share app cursor', {
                legacyCode: 'bad_request',
            });
        }
        const after = decoded === undefined ? null : String(decoded.appUid);
        const outbound = this.#outboundApps(userId);

        const rows = await this.clients.db.read(
            'SELECT `app_uid`, COUNT(*) AS `count` FROM (' +
                outbound.sql +
                ') AS `outbound`' +
                (after === null ? '' : ' WHERE `app_uid` > ?') +
                ' GROUP BY `app_uid` ORDER BY `app_uid` LIMIT ?',
            [...outbound.params, ...(after === null ? [] : [after]), size + 1],
        );

        // An app uid rather than a sequence position, so it needn't be sealed.
        const page = keysetPage(rows, size, undefined, (last) => ({
            appUid: String(last.app_uid),
        }));
        return {
            items: page.rows.map((row) => ({
                appUid: row.app_uid === '' ? null : String(row.app_uid),
                count: Number(row.count),
            })),
            cursor: page.cursor,
        };
    }

    /** How many apps `listOutboundApps` walks. */
    async countOutboundApps(userId) {
        const outbound = this.#outboundApps(userId);
        const rows = await this.clients.db.read(
            'SELECT COUNT(*) AS `count` FROM (SELECT DISTINCT `app_uid` FROM (' +
                outbound.sql +
                ') AS `outbound`) AS `apps`',
            outbound.params,
        );
        return Number(rows[0]?.count ?? 0);
    }

    /** Everyone with an active share on one node, whoever issued it. */
    async listByFsentry(fsentryId) {
        return this.listReaching([fsentryId]);
    }

    /**
     * Active shares on any of `fsentryIds` — a node plus its ancestors, which
     * the caller has already resolved to row ids.
     *
     * This sits behind every file-write event, so it must stay on
     * `idx_share_fsentry`: a plain `IN` does, whereas joining `fsentries` and
     * OR-ing a path match does not, and the optimizer falls back to a scan of
     * `share`.
     *
     * @param {number[]} fsentryIds
     */
    async listReaching(fsentryIds) {
        if (fsentryIds.length === 0) return [];
        const placeholders = fsentryIds.map(() => '?').join(', ');
        const rows = await this.clients.db.read(
            `SELECT * FROM \`share\` WHERE \`fsentry_id\` IN (${placeholders}) ` +
                'AND `holder_user_id` IS NOT NULL ORDER BY `id`',
            fsentryIds,
        );
        return rows.map((r) => this.#normalizeRow(r));
    }

    /**
     * Active shares on a directory and everything beneath it. Walks by parent
     * linkage, not path prefix — `fsentries.path` is lazily backfilled and NULL
     * on old rows, so a LIKE would skip those descendants' shares.
     *
     * @param {number} fsentryId
     */
    async listByFsentrySubtree(fsentryId) {
        return this.#listSubtree(
            fsentryId,
            'WHERE `share`.`holder_user_id` IS NOT NULL ',
        );
    }

    /**
     * Team-held rows on a directory or anything beneath it. What a revoked
     * issuer re-shared to _teams_; `listByFsentrySubtree` only sees holders.
     *
     * @param {number} fsentryId
     */
    async listGroupSharesBySubtree(fsentryId) {
        return this.#listSubtree(
            fsentryId,
            'WHERE `share`.`holder_group_id` IS NOT NULL ',
        );
    }

    /**
     * Every share row on a node and everything beneath it, whatever kind —
     * user, group and link shares plus unclaimed invites.
     * `listByFsentrySubtree` answers the narrower question; this one is for
     * retiring the lot. Pass `primary` when a share may be too new for a
     * replica.
     *
     * @param {number} fsentryId
     * @param {{ primary?: boolean }} [opts]
     */
    async listAllByFsentrySubtree(fsentryId, { primary = false } = {}) {
        return this.#listSubtree(fsentryId, '', primary);
    }

    /**
     * Team shares reaching these nodes, one row per member. Members hold
     * through the group, so without this a shared folder never pushes them a
     * change and goes stale until they refresh.
     *
     * @param {number[]} fsentryIds
     */
    async listGroupReachingMembers(fsentryIds) {
        if (fsentryIds.length === 0) return [];
        const placeholders = fsentryIds.map(() => '?').join(', ');
        const rows = await this.clients.db.read(
            'SELECT `share`.*, `ug`.`user_id` AS `member_user_id` FROM `share` ' +
                'JOIN `jct_user_group` `ug` ON `ug`.`group_id` = `share`.`holder_group_id` ' +
                'JOIN `group` `g` ON `g`.`id` = `share`.`holder_group_id` ' +
                `WHERE \`share\`.\`fsentry_id\` IN (${placeholders}) ` +
                'AND `share`.`holder_group_id` IS NOT NULL ' +
                'AND `g`.`deleted_at` IS NULL ' +
                'ORDER BY `share`.`id`',
            fsentryIds,
        );
        // Shaped as a holder row, so the caller's fan-out needs no group branch.
        return rows.map((r) => ({
            ...this.#normalizeRow(r),
            holder_user_id: Number(r.member_user_id),
        }));
    }

    /**
     * Whether any share row sits on one of `userId`'s entries. A write to an
     * owner with none has no audience to look for, and nearly every owner has
     * none.
     *
     * @param {number} userId
     * @returns {Promise<boolean>}
     */
    async ownerHasShares(userId) {
        const rows = await this.clients.db.read(
            'SELECT 1 AS `found` FROM `share` WHERE ' +
                '`entry_owner_user_id` = ? LIMIT 1',
            [userId],
        );
        return rows.length > 0;
    }

    /**
     * Everyone who issued any share row (active, pending or team-held) on a
     * directory or anything beneath it.
     *
     * @param {number} fsentryId
     * @returns {Promise<number[]>}
     */
    async listIssuerIdsBySubtree(fsentryId) {
        const rows = await this.clients.db.read(
            this.#subtreeCte() +
                'SELECT DISTINCT `share`.`issuer_user_id` FROM `share` ' +
                'JOIN `subtree` ON `share`.`fsentry_id` = `subtree`.`id`',
            [fsentryId],
        );
        return rows.map((row) => Number(row.issuer_user_id));
    }

    /**
     * Which of `fsentryIds` carry a share, pending invites included, each
     * mapped to whether it has a row other than a link share — a link alone
     * counts only while the owner's plan covers link sharing.
     *
     * @param {number[]} fsentryIds
     * @param {number} ownerId Who owns all of them
     * @returns {Promise<Map<number, boolean>>}
     */
    async getSharedFsentryIds(fsentryIds, ownerId) {
        const ids = [
            ...new Set(
                fsentryIds.map(Number).filter((id) => Number.isFinite(id)),
            ),
        ];
        const shared = new Map();
        const open = this.#openLinkFilter(ownerId);
        for (let i = 0; i < ids.length; i += SHARED_IDS_CHUNK_SIZE) {
            const chunk = ids.slice(i, i + SHARED_IDS_CHUNK_SIZE);
            const placeholders = chunk.map(() => '?').join(', ');
            const rows = await this.clients.db.read(
                'SELECT `fsentry_id`, ' +
                    'MAX(CASE WHEN `anyone` IS NULL THEN 1 ELSE 0 END) AS `direct` ' +
                    `FROM \`share\` WHERE \`fsentry_id\` IN (${placeholders})` +
                    open.sql +
                    ' GROUP BY `fsentry_id`',
                [...chunk, ...open.params],
            );
            for (const row of rows) {
                shared.set(Number(row.fsentry_id), Number(row.direct) === 1);
            }
        }
        return shared;
    }

    /**
     * @param {number} holderUserId
     * @param {{ groupIds?: number[] }} [opts] Same union as `listByHolder`, or
     *   `includeTotal` undercounts a member's team shares.
     */
    async countByHolder(holderUserId, { groupIds = [] } = {}) {
        const groups = [...new Set(groupIds)].filter(Boolean);
        // Same union as `listByHolder`, blocks included, or the total and the
        // page disagree.
        const { holderClause, holderParams } = this.#holderClause(
            holderUserId,
            groups,
        );
        const rows = await this.clients.db.read(
            `SELECT COUNT(*) AS \`count\` FROM \`share\` WHERE ${holderClause}`,
            holderParams,
        );
        return Number(rows[0]?.count ?? 0);
    }

    /**
     * The holder's own rows, plus their teams' rows on items that aren't
     * theirs: what they shared with their own team, or a teammate shared of
     * something they own, was not shared with them. A row with no owner
     * recorded is listed: the grant exists whoever owns the entry.
     */
    #holderClause(holderUserId, groups) {
        if (groups.length === 0) {
            return {
                holderClause: '`holder_user_id` = ?',
                holderParams: [holderUserId],
            };
        }
        return {
            holderClause:
                '(`holder_user_id` = ? OR (`holder_group_id` IN (' +
                groups.map(() => '?').join(', ') +
                ') AND `issuer_user_id` <> ? AND ' +
                '(`entry_owner_user_id` IS NULL OR `entry_owner_user_id` <> ?)))',
            holderParams: [holderUserId, ...groups, holderUserId, holderUserId],
        };
    }

    /**
     * Pending invites for one address: a share aimed at someone who had no
     * account when it was made. `fsentry_id` distinguishes these from the
     * legacy invite rows, which name no node.
     *
     * @param {string} recipientEmail
     */
    async listPendingByEmail(recipientEmail) {
        const rows = await this.clients.db.read(
            'SELECT * FROM `share` WHERE `recipient_email` = ? AND ' +
                '`holder_user_id` IS NULL AND `fsentry_id` IS NOT NULL ' +
                'ORDER BY `id`',
            [recipientEmail],
        );
        // The collation also matches accent variants, which are other addresses.
        return rows
            .filter((r) => isSameAddress(r.recipient_email, recipientEmail))
            .map((r) => this.#normalizeRow(r));
    }

    /**
     * Team shares on these nodes. Neither `listByFsentry` (holder rows) nor the
     * invite feed matches them, so without this the share dialog shows nothing
     * for a file shared with a team.
     *
     * @param {number[]} fsentryIds
     */
    async listGroupOnFsentries(fsentryIds) {
        if (fsentryIds.length === 0) return [];
        const placeholders = fsentryIds.map(() => '?').join(', ');
        const rows = await this.clients.db.read(
            'SELECT `share`.* FROM `share` ' +
                'JOIN `group` `g` ON `g`.`id` = `share`.`holder_group_id` ' +
                `WHERE \`share\`.\`fsentry_id\` IN (${placeholders}) ` +
                'AND `share`.`holder_group_id` IS NOT NULL ' +
                'AND `g`.`deleted_at` IS NULL ORDER BY `share`.`id`',
            fsentryIds,
        );
        return rows.map((r) => this.#normalizeRow(r));
    }

    /**
     * Unclaimed invites on one node, whoever sent them. What someone managing
     * the node needs to see who has been asked but has not arrived.
     *
     * A team share also has no `holder_user_id` -- its holder is the group --
     * and a link share has none at all, so all three are checked, or those are
     * listed here as invites to a blank address.
     *
     * @param {number} fsentryId
     */
    async listPendingOnFsentry(fsentryId) {
        const rows = await this.clients.db.read(
            'SELECT * FROM `share` WHERE `fsentry_id` = ? AND ' +
                '`holder_user_id` IS NULL AND `holder_group_id` IS NULL ' +
                'AND `anyone` IS NULL ORDER BY `id`',
            [fsentryId],
        );
        return rows.map((r) => this.#normalizeRow(r));
    }

    // -- Writes -------------------------------------------------------

    /**
     * Record an invite for an address with no account yet, or move an existing
     * one to a new mode.
     *
     * Deduped on (email, node, issuer) in code: the unique index covers
     * `holder_user_id`, which is NULL here, and SQL treats NULLs as distinct —
     * so re-inviting would otherwise pile up rows.
     *
     * `recipientEmail` is the canonical form claims match on; `displayEmail` is
     * what the sharer typed, kept for the dialog and nothing else.
     *
     * @param {object} input
     * @param {number} input.issuerUserId
     * @param {string} input.recipientEmail
     * @param {string} [input.displayEmail]
     * @param {number} input.fsentryId
     * @param {string} input.mode
     * @param {string | null} [input.issuerAppUid]
     */
    async upsertPending({
        issuerUserId,
        recipientEmail,
        displayEmail,
        fsentryId,
        mode,
        issuerAppUid = null,
    }) {
        if (!issuerUserId || !recipientEmail || !fsentryId || !mode) {
            throw new Error(
                'upsertPending: issuerUserId, recipientEmail, fsentryId and mode are required',
            );
        }

        // The primary: nothing else dedupes these, so a replica that hasn't
        // seen a moment-old invite would let a second row in. The collation
        // also matches accent variants, which are other addresses.
        const existing = (
            await this.clients.db.pread(
                'SELECT * FROM `share` WHERE `recipient_email` = ? AND ' +
                    '`fsentry_id` = ? AND `issuer_user_id` = ? AND ' +
                    '`holder_user_id` IS NULL',
                [recipientEmail, fsentryId, issuerUserId],
            )
        ).filter((row) => isSameAddress(row.recipient_email, recipientEmail));
        // The key an active share uses, so one reader covers both.
        const attribution = this.#attribution(existing[0], issuerAppUid);
        const data = JSON.stringify({
            ...attribution,
            ...(displayEmail && displayEmail !== recipientEmail
                ? { invitedAddress: displayEmail }
                : {}),
        });
        if (existing[0]?.uid) {
            const updated = await this.clients.db.write(
                'UPDATE `share` SET `mode` = ?, `data` = ? WHERE `uid` = ?',
                [mode, data, existing[0].uid],
            );
            // The rest of the row is the replica's copy; a pending row's other
            // columns only change when it is claimed or its node changes hands.
            const row = updated.anyRowsAffected
                ? this.#normalizeRow({ ...existing[0], mode, data })
                : await this.getByUid(existing[0].uid, { primary: true });
            return { row, created: false };
        }

        const uid = uuidv4();
        await this.clients.db.write(
            'INSERT INTO `share` (`uid`, `issuer_user_id`, `recipient_email`, ' +
                '`fsentry_id`, `mode`, `data`, `entry_owner_user_id`) ' +
                'VALUES (?, ?, ?, ?, ?, ?, ' +
                '(SELECT `user_id` FROM `fsentries` WHERE `id` = ?))',
            [
                uid,
                issuerUserId,
                recipientEmail,
                fsentryId,
                mode,
                data,
                fsentryId,
            ],
        );
        // `entry_owner_user_id` came from a subquery only the primary has run.
        return {
            row: await this.getByUid(uid, { primary: true }),
            created: true,
        };
    }

    async create({ issuerUserId, recipientEmail, data }) {
        if (!issuerUserId || !recipientEmail) {
            throw new Error(
                'create: issuerUserId and recipientEmail are required',
            );
        }
        const db = this.clients.db;
        const uid = uuidv4();
        const serialized =
            typeof data === 'string' ? data : JSON.stringify(data ?? {});
        // Stamped rather than defaulted, so the row is known without a read.
        const createdAt = Math.floor(Date.now() / 1000);
        const { insertId } = await db.write(
            'INSERT INTO `share` (`uid`, `issuer_user_id`, `recipient_email`, ' +
                '`data`, `created_at`) VALUES (?, ?, ?, ?, ' +
                `${db.timestampFromUnixSql()})${db.returningIdClause()}`,
            [uid, issuerUserId, recipientEmail, serialized, createdAt],
        );
        return this.#normalizeRow({
            id: Number(insertId),
            uid,
            issuer_user_id: issuerUserId,
            recipient_email: recipientEmail,
            data: serialized,
            created_at: db.timestampValue(createdAt),
            holder_user_id: null,
            fsentry_id: null,
            mode: null,
            applied_at: null,
            holder_group_id: null,
            anyone: null,
            entry_owner_user_id: null,
            link_nonce: null,
            expires_at: null,
        });
    }

    /**
     * Record an active share, or move an existing one to a new mode. Keyed on
     * (holder, fsentry, issuer), so two people with manage rights keep their
     * own rows. One statement, so concurrent shares of the same triple settle
     * on one row rather than one of them failing the unique key.
     *
     * @param {object} input
     * @param {number} input.issuerUserId
     * @param {number} input.holderUserId
     * @param {number} input.fsentryId
     * @param {string} input.mode
     * @param {string | null} [input.recipientEmail]
     * @param {string | null} [input.issuerAppUid]
     */
    async upsertActive({
        issuerUserId,
        holderUserId,
        fsentryId,
        mode,
        recipientEmail = null,
        issuerAppUid = null,
    }) {
        if (!issuerUserId || !holderUserId || !fsentryId || !mode) {
            throw new Error(
                'upsertActive: issuerUserId, holderUserId, fsentryId and mode are required',
            );
        }

        // The user's grant; `data` records which app asked for it.
        return this.#upsertHeld('holder_user_id', holderUserId, {
            issuerUserId,
            fsentryId,
            mode,
            recipientEmail: recipientEmail ?? '',
            issuerAppUid,
        });
    }

    /**
     * The team-holder form; `holder_user_id` stays NULL, so `0077`'s group
     * index constrains these rows rather than the user-holder one.
     *
     * @param {object} input
     * @param {number} input.issuerUserId
     * @param {number} input.holderGroupId
     * @param {number} input.fsentryId
     * @param {string} input.mode
     * @param {string | null} [input.issuerAppUid]
     */
    async upsertActiveGroup({
        issuerUserId,
        holderGroupId,
        fsentryId,
        mode,
        issuerAppUid = null,
    }) {
        if (!issuerUserId || !holderGroupId || !fsentryId || !mode) {
            throw new Error(
                'upsertActiveGroup: issuerUserId, holderGroupId, fsentryId and mode are required',
            );
        }
        return this.#upsertHeld('holder_group_id', holderGroupId, {
            issuerUserId,
            fsentryId,
            mode,
            // NOT NULL since `0067`; a team has no address.
            recipientEmail: '',
            issuerAppUid,
        });
    }

    /**
     * @param {object} input
     * @param {number} input.holderGroupId
     * @param {number} input.fsentryId
     * @param {number} input.issuerUserId
     * @param {{ primary?: boolean }} [opts]
     */
    async getActiveGroup(
        { holderGroupId, fsentryId, issuerUserId },
        { primary = false } = {},
    ) {
        return this.#getHeld(
            'holder_group_id',
            holderGroupId,
            { fsentryId, issuerUserId },
            primary,
        );
    }

    /** Every team-held share of this node, whoever issued it. */
    async listGroupSharesByFsentry(fsentryId) {
        const rows = await this.clients.db.read(
            'SELECT * FROM `share` WHERE `fsentry_id` = ? AND `holder_group_id` IS NOT NULL',
            [fsentryId],
        );
        return rows.map((row) => this.#normalizeRow(row)).filter(Boolean);
    }

    /**
     * @param {object} input
     * @param {number} input.holderGroupId
     * @param {number} input.fsentryId
     * @param {number | null} [input.issuerUserId]
     */
    async deleteActiveGroup({ holderGroupId, fsentryId, issuerUserId = null }) {
        return this.#deleteHeld('holder_group_id', holderGroupId, {
            fsentryId,
            issuerUserId,
        });
    }

    /**
     * @param {object} input
     * @param {number} input.holderUserId
     * @param {number} input.fsentryId
     * @param {number} input.issuerUserId
     * @param {{ primary?: boolean }} [opts]
     */
    async getActive(
        { holderUserId, fsentryId, issuerUserId },
        { primary = false } = {},
    ) {
        return this.#getHeld(
            'holder_user_id',
            holderUserId,
            { fsentryId, issuerUserId },
            primary,
        );
    }

    /**
     * Drop one active share. Omit `issuerUserId` to clear every issuer's share
     * of that node with that holder — what an owner revoking access wants.
     *
     * @param {object} input
     * @param {number} input.holderUserId
     * @param {number} input.fsentryId
     * @param {number | null} [input.issuerUserId]
     */
    async deleteActive({ holderUserId, fsentryId, issuerUserId = null }) {
        return this.#deleteHeld('holder_user_id', holderUserId, {
            fsentryId,
            issuerUserId,
        });
    }

    /**
     * Claim a pending invite for the user who signed up. Updates rather than
     * deletes, so the share survives as an index row.
     *
     * @param {object} input
     * @param {string} input.uid
     * @param {number} input.holderUserId
     * @param {string | null} [input.mode]
     */
    async applyPending({ uid, holderUserId, mode = null }) {
        if (!uid || !holderUserId) {
            throw new Error('applyPending: uid and holderUserId are required');
        }
        const result = await this.clients.db.write(
            'UPDATE `share` SET `holder_user_id` = ?, `applied_at` = CURRENT_TIMESTAMP' +
                (mode === null ? '' : ', `mode` = ?') +
                ' WHERE `uid` = ? AND `holder_user_id` IS NULL',
            [holderUserId, ...(mode === null ? [] : [mode]), uid],
        );
        if (!result.anyRowsAffected) return null;
        // Only the uid is known here; the caller holds the replica's copy.
        return this.getByUid(uid, { primary: true });
    }

    /**
     * Drop every active share on any of `fsentryIds`. Used when a node changes
     * hands: the fsentry survives, so the delete cascade that normally retires
     * its shares never fires.
     *
     * @param {number[]} fsentryIds
     * @param {string[]} [entryUuids] The nodes' uuids; looked up when omitted.
     */
    async deleteByFsentryIds(fsentryIds, entryUuids) {
        if (fsentryIds.length === 0) return 0;
        const placeholders = fsentryIds.map(() => '?').join(', ');
        const result = await this.clients.db.write(
            `DELETE FROM \`share\` WHERE \`fsentry_id\` IN (${placeholders})`,
            fsentryIds,
        );
        // Which of these nodes held a link is no longer known, so mark them all.
        if (result.anyRowsAffected) {
            await this.#markLinksRevoked(fsentryIds, entryUuids);
        }
        return result.affectedRows;
    }

    /**
     * Drop the unclaimed invites `issuerUserId` sent on a directory and
     * everything beneath it. Used when an issuer loses their authority over the
     * node: nothing else retires their invites — the claim path drops them one
     * by one, but only when the recipient shows up.
     *
     * @param {number} issuerUserId
     * @param {number} fsentryId
     */
    /**
     * Re-point `entry_owner_user_id` at `newOwnerId` for every share on `path`
     * or anything under it. A move into someone else's tree re-owns the whole
     * subtree, and a stale owner here silently drops rows from the outbound
     * listing it keys.
     *
     * @param {number} newOwnerId @param {string} path
     */
    async reassignEntryOwnerUnder(newOwnerId, path) {
        await this.clients.db.write(
            'UPDATE `share` SET `entry_owner_user_id` = ? WHERE `fsentry_id` ' +
                'IN (SELECT `id` FROM `fsentries` WHERE `path` = ? OR ' +
                "`path` LIKE ? ESCAPE '!')",
            [newOwnerId, path, `${escapeLike(path)}/%`],
        );
    }

    /**
     * @param {number} issuerUserId @param {number} fsentryId
     * @param {{ exemptFsentryIds?: number[] }} [opts]
     */
    async deletePendingByIssuerSubtree(
        issuerUserId,
        fsentryId,
        { exemptFsentryIds = [] } = {},
    ) {
        // Read-then-delete rather than a CTE inside the DELETE, which the
        // dialects disagree on. The gap between the two only ever leaves an
        // invite standing, and the claim path re-checks authority anyway.
        const exempt = new Set(exemptFsentryIds.map(Number));
        const rows = await this.clients.db.read(
            this.#subtreeCte() +
                'SELECT `share`.`uid`, `share`.`fsentry_id` FROM `share` ' +
                'JOIN `subtree` ON `share`.`fsentry_id` = `subtree`.`id` ' +
                // Group and link rows also have no holder user; deleting one
                // here would drop the index row and leave its grant standing.
                'WHERE `share`.`holder_user_id` IS NULL AND ' +
                '`share`.`holder_group_id` IS NULL AND ' +
                '`share`.`anyone` IS NULL AND ' +
                '`share`.`issuer_user_id` = ?',
            [fsentryId, issuerUserId],
        );
        // Not the ones on a node they manage in their own right.
        const retired = rows.filter(
            (row) => !exempt.has(Number(row.fsentry_id)),
        );
        if (retired.length === 0) return 0;
        const placeholders = retired.map(() => '?').join(', ');
        const result = await this.clients.db.write(
            `DELETE FROM \`share\` WHERE \`uid\` IN (${placeholders})`,
            retired.map((row) => row.uid),
        );
        return result.affectedRows;
    }

    /**
     * Drop the unclaimed invites `issuerUserId` sent through the app `appUid`.
     * The app is recorded in `data`, so rows are read a page at a time and
     * matched here. A row claimed meanwhile is left alone.
     *
     * @param {number} issuerUserId
     * @param {string} appUid
     */
    async deletePendingIssuedByApp(issuerUserId, appUid) {
        let afterId = 0;
        let deleted = 0;
        for (;;) {
            const rows = await this.clients.db.pread(
                'SELECT `id`, `uid`, `data` FROM `share` WHERE ' +
                    '`issuer_user_id` = ? AND `holder_user_id` IS NULL AND ' +
                    '`holder_group_id` IS NULL AND `anyone` IS NULL AND ' +
                    '`fsentry_id` IS NOT NULL AND `id` > ? ORDER BY `id` LIMIT ?',
                [issuerUserId, afterId, PENDING_SWEEP_PAGE_SIZE],
            );
            const uids = rows
                .filter((row) => this.#recordedApp(row.data) === appUid)
                .map((row) => row.uid);
            if (uids.length > 0) {
                const placeholders = uids.map(() => '?').join(', ');
                const result = await this.clients.db.write(
                    `DELETE FROM \`share\` WHERE \`uid\` IN (${placeholders}) ` +
                        'AND `holder_user_id` IS NULL',
                    uids,
                );
                deleted += result.affectedRows;
            }
            if (rows.length < PENDING_SWEEP_PAGE_SIZE) return deleted;
            afterId = Number(rows[rows.length - 1].id);
        }
    }

    /**
     * Delete an invite only while it is still unclaimed: once a claim has named
     * a holder, its grant is being written and the row has to stay to show it.
     *
     * @param {string} uid
     */
    async deletePendingByUid(uid) {
        const result = await this.clients.db.write(
            'DELETE FROM `share` WHERE `uid` = ? AND `holder_user_id` IS NULL ' +
                'AND `holder_group_id` IS NULL AND `anyone` IS NULL',
            [uid],
        );
        return result.anyRowsAffected;
    }

    async deleteByUid(uid) {
        const result = await this.clients.db.write(
            'DELETE FROM `share` WHERE `uid` = ?',
            [uid],
        );
        return result.anyRowsAffected;
    }

    // -- Anyone with the link -----------------------------------------
    //
    // One row per node with `anyone` = 1 and no holder of any kind. Unlike
    // every other row here it is not an index over a permission: nothing in
    // the permission tables stands behind it, and ACLService reads it directly.
    // With a `link_nonce` it needs no account, and ACLService never reads it.

    /** How long after a link is withdrawn reads of its node go to the primary. */
    static REVOKED_LINK_PRIMARY_WINDOW_SECONDS = 30;

    /**
     * Per node, under both its row id and its uuid since lookups come by
     * either. One hash tag, so a lookup's keys MGET from one cluster slot.
     *
     * @param {'id' | 'uuid'} kind
     * @param {number | string} value
     */
    static revokedLinkKey(kind, value) {
        const part = kind === 'id' ? Number(value) : String(value);
        return `share:anyone:revoked:{links}:${kind}:${part}`;
    }

    /** Past the replica while a link on one of these nodes was just withdrawn. */
    async #readAnyone(sql, params, markerKeys) {
        let recent = false;
        try {
            const keys = [...new Set(markerKeys)];
            if (keys.length > 0) {
                const marks = await this.clients.redis.mget(...keys);
                recent = marks.some(Boolean);
            }
        } catch {
            // Unreadable marker reads as no revoke; the row is still checked.
        }
        return recent
            ? this.clients.db.pread(sql, params)
            : this.clients.db.read(sql, params);
    }

    /**
     * The link share on one node, of either kind and expired or not, if any.
     *
     * @param {number} fsentryId
     */
    async getAnyone(fsentryId, { primary = false } = {}) {
        const sql =
            'SELECT * FROM `share` WHERE `fsentry_id` = ? AND `anyone` = 1 LIMIT 1';
        const rows = primary
            ? await this.clients.db.pread(sql, [fsentryId])
            : await this.#readAnyone(
                  sql,
                  [fsentryId],
                  [ShareStore.revokedLinkKey('id', fsentryId)],
              );
        return this.#normalizeRow(rows[0]) ?? null;
    }

    /**
     * Working link shares, of both kinds, on any of `fsentryIds` — a node plus
     * its ancestors.
     *
     * @param {number[]} fsentryIds
     * @param {number} ownerId Who owns all of them
     */
    async listAnyoneOnFsentries(fsentryIds, ownerId, { primary = false } = {}) {
        if (fsentryIds.length === 0) return [];
        const placeholders = fsentryIds.map(() => '?').join(', ');
        const open = this.#openLinkFilter(ownerId);
        const sql =
            `SELECT * FROM \`share\` WHERE \`fsentry_id\` IN (${placeholders}) ` +
            `AND \`anyone\` = 1${open.sql} ORDER BY \`id\``;
        const params = [...fsentryIds, ...open.params];
        const rows = primary
            ? await this.clients.db.pread(sql, params)
            : await this.#readAnyone(
                  sql,
                  params,
                  fsentryIds.map((id) => ShareStore.revokedLinkKey('id', id)),
              );
        return rows.map((r) => this.#normalizeRow(r));
    }

    /**
     * Link shares for signed-in accounts reaching any of `uuids`, with who owns
     * each node. The ACL knows an entry's ancestors by uuid rather than row id,
     * so the join is done here instead of asking it to resolve them first.
     *
     * @param {string[]} uuids
     * @returns {Promise<
     *     { mode: string; entryUuid: string; ownerUserId: number }[]
     * >}
     */
    async listAnyoneReaching(uuids) {
        if (uuids.length === 0) return [];
        const placeholders = uuids.map(() => '?').join(', ');
        const rows = await this.#readAnyone(
            'SELECT `share`.`mode`, `fsentries`.`uuid` AS `entry_uuid`, ' +
                '`fsentries`.`user_id` AS `owner_user_id` FROM `share` ' +
                'JOIN `fsentries` ON `fsentries`.`id` = `share`.`fsentry_id` ' +
                `WHERE \`fsentries\`.\`uuid\` IN (${placeholders}) ` +
                'AND `share`.`anyone` = 1 AND `share`.`link_nonce` IS NULL',
            uuids,
            uuids.map((uuid) => ShareStore.revokedLinkKey('uuid', uuid)),
        );
        return rows.map((row) => ({
            mode: String(row.mode),
            entryUuid: String(row.entry_uuid),
            ownerUserId: Number(row.owner_user_id),
        }));
    }

    /**
     * A link that needs no account, with its node's uuid. From the primary: a
     * withdrawn link must not open off a lagging replica.
     *
     * @param {string} uid
     */
    async getNoAccountLink(uid) {
        const rows = await this.clients.db.pread(
            'SELECT `share`.*, `fsentries`.`uuid` AS `entry_uuid` FROM `share` ' +
                'JOIN `fsentries` ON `fsentries`.`id` = `share`.`fsentry_id` ' +
                'WHERE `share`.`uid` = ? AND `share`.`anyone` = 1 AND ' +
                '`share`.`link_nonce` IS NOT NULL LIMIT 1',
            [uid],
        );
        return this.#normalizeRow(rows[0]) ?? null;
    }

    /**
     * Record a link share, or move the node's existing one to a new mode or
     * kind. One statement on the (fsentry, anyone) key, so two owners' sessions
     * setting it at once settle on one row. Null, with nothing written, unless
     * the issuer owns the node as the statement runs.
     *
     * @param {object} input
     * @param {number} input.issuerUserId
     * @param {number} input.fsentryId
     * @param {string} input.mode
     * @param {string | null} [input.issuerAppUid]
     * @param {{
     *     nonce: string;
     *     expiresAt?: number | null;
     *     replace: boolean;
     * } | null} [input.noAccount]
     *   Makes it a link that needs no account. A nonce already there stays, and
     *   so does its link, unless `replace`. The expiry already there stays when
     *   `expiresAt` is left out. A link that has ended starts over, keeping
     *   neither. Without this the row is for signed-in accounts, and any nonce
     *   and expiry are cleared.
     * @param {{
     *     link_nonce?: string | null;
     *     expires_at?: number | null;
     * } | null} [input.prior]
     *   The row being changed, as the caller read it, so nodes holding it are
     *   told when the write ends or re-times its link.
     */
    async upsertAnyone({
        issuerUserId,
        fsentryId,
        mode,
        issuerAppUid = null,
        noAccount = null,
        prior: replaced = null,
    }) {
        if (!issuerUserId || !fsentryId || !mode) {
            throw new Error(
                'upsertAnyone: issuerUserId, fsentryId and mode are required',
            );
        }
        // As the other upserts: re-issuing may lose the app, never switch it.
        const prior = issuerAppUid ? await this.getAnyone(fsentryId) : null;
        const data = JSON.stringify(this.#attribution(prior, issuerAppUid));
        // The row lock makes this wait for a change of owner underway, so the
        // link is either refused or there for that change's cleanup. MariaDB
        // has no `FOR SHARE`.
        const lock = this.clients.db.case({
            sqlite: '',
            mysql: 'LOCK IN SHARE MODE ',
            postgres: 'FOR SHARE ',
        });
        const nonce = noAccount?.nonce ?? null;
        const expiresAt = noAccount?.expiresAt ?? null;
        const now = Date.now();
        // Decided in the statement, so two sessions making or renewing the link
        // at once are both told of the one that stands. The nonce goes first:
        // MySQL's later assignments see the new `expires_at`.
        const ended = '`share`.`expires_at` <= ?';
        const [setNonce, nonceParams] =
            noAccount && !noAccount.replace
                ? [
                      `CASE WHEN ${ended} THEN ? ELSE COALESCE(\`share\`.\`link_nonce\`, ?) END`,
                      [now, nonce, nonce],
                  ]
                : ['?', [nonce]];
        const [setExpiry, expiryParams] =
            noAccount && noAccount.expiresAt === undefined
                ? [
                      `CASE WHEN ${ended} THEN NULL ELSE \`share\`.\`expires_at\` END`,
                      [now],
                  ]
                : ['?', [expiresAt]];
        const written = await this.clients.db.write(
            'INSERT INTO `share` (`uid`, `issuer_user_id`, `recipient_email`, ' +
                '`fsentry_id`, `anyone`, `mode`, `data`, `link_nonce`, ' +
                '`expires_at`, `entry_owner_user_id`, `applied_at`) ' +
                'SELECT ?, ?, ?, `fsentries`.`id`, 1, ?, ?, ?, ?, ' +
                '`fsentries`.`user_id`, CURRENT_TIMESTAMP FROM `fsentries` ' +
                `WHERE \`fsentries\`.\`id\` = ? AND \`fsentries\`.\`user_id\` = ? ${lock}` +
                this.clients.db.upsertClause(
                    ['fsentry_id', 'anyone'],
                    ['mode', 'data', 'issuer_user_id'],
                ) +
                `, \`link_nonce\` = ${setNonce}, \`expires_at\` = ${setExpiry}`,
            [
                uuidv4(),
                issuerUserId,
                // NOT NULL since `0067`; nobody in particular has an address.
                '',
                mode,
                data,
                nonce,
                expiresAt,
                fsentryId,
                issuerUserId,
                mode,
                data,
                issuerUserId,
                ...nonceParams,
                ...expiryParams,
            ],
        );
        if (!written.anyRowsAffected) return null;
        // As `upsertActive`: only the primary knows the row this settled on.
        const row = await this.getAnyone(fsentryId, { primary: true });
        const changed = (column) =>
            (replaced?.[column] ?? null) !== (row?.[column] ?? null);
        if (replaced && (changed('link_nonce') || changed('expires_at'))) {
            await this.#markLinksRevoked([fsentryId]);
        }
        return row;
    }

    /**
     * Drop the link share on one node.
     *
     * @param {number} fsentryId
     * @param {string} [entryUuid] The node's uuid; looked up when omitted.
     * @param {{ requireAccount?: boolean }} [opts] Only a link of this kind.
     */
    async deleteAnyone(fsentryId, entryUuid, { requireAccount } = {}) {
        const kind =
            requireAccount === undefined
                ? ''
                : ` AND \`link_nonce\` IS ${requireAccount ? '' : 'NOT '}NULL`;
        const result = await this.clients.db.write(
            `DELETE FROM \`share\` WHERE \`fsentry_id\` = ? AND \`anyone\` = 1${kind}`,
            [fsentryId],
        );
        const removed = result.anyRowsAffected;
        if (removed) {
            await this.#markLinksRevoked(
                [fsentryId],
                entryUuid ? [entryUuid] : undefined,
            );
        }
        return removed;
    }

    // -- Links that take files ----------------------------------------
    //
    // One row per folder with `anyone` = 2, and one in `share_uploads` beside
    // it. Read from the primary throughout: what a visitor may still send
    // depends on the last upload that finished.

    /**
     * A link that takes files, with its folder's uuid, limits and counts.
     *
     * @param {string} uid
     */
    async getUploadLink(uid) {
        return this.#uploadLinkBy('uid', uid);
    }

    /**
     * The link that takes files for one folder, expired or not, if any.
     *
     * @param {number} fsentryId
     */
    async getUploadLinkOn(fsentryId) {
        return this.#uploadLinkBy('fsentry_id', fsentryId);
    }

    async #uploadLinkBy(column, value) {
        const [row] = await this.clients.db.pread(
            'SELECT `share`.*, `share_uploads`.*, ' +
                '`fsentries`.`uuid` AS `entry_uuid` FROM `share` ' +
                'JOIN `share_uploads` ON `share_uploads`.`share_id` = `share`.`id` ' +
                'JOIN `fsentries` ON `fsentries`.`id` = `share`.`fsentry_id` ' +
                `WHERE \`share\`.\`${column}\` = ? AND ` +
                '`share`.`anyone` = 2 LIMIT 1',
            [value],
        );
        return row
            ? { ...this.#normalizeRow(row), upload: uploadOf(row) }
            : null;
    }

    /** How many links that take files work for this owner. */
    async countUploadLinks(issuerUserId) {
        const rows = await this.clients.db.pread(
            'SELECT COUNT(*) AS `count` FROM `share` WHERE ' +
                '`issuer_user_id` = ? AND `anyone` = 2 AND `expires_at` > ?',
            [issuerUserId, Date.now()],
        );
        return Number(rows[0]?.count ?? 0);
    }

    /**
     * Make a folder's link that takes files, or change the one it has, which
     * keeps its address, its counts and whatever `changes` leaves out. One that
     * has ended is replaced by a new one. Null, with nothing changed, unless
     * the issuer owns the folder as the statement runs.
     *
     * @param {object} input
     * @param {number} input.issuerUserId
     * @param {number} input.fsentryId
     * @param {string} input.nonce For a new link, or a new address
     * @param {boolean} input.rotate Give a link already there a new address
     * @param {Partial<
     *     import('../../services/share/uploadLink').UploadLinkSettings
     * >} input.changes
     * @param {import('../../services/share/uploadLink').UploadLinkSettings} input.defaults
     *   For a new link
     */
    async saveUploadLink({
        issuerUserId,
        fsentryId,
        nonce,
        rotate,
        changes,
        defaults,
    }) {
        const { db } = this.clients;
        const whenNew = { ...defaults, ...changes };
        const changed = Object.entries(UPLOAD_LINK_COLUMNS).filter(
            ([name]) => changes[name] !== undefined,
        );
        // As in `upsertAnyone`: waits for a change of owner underway.
        const lock = db.case({
            sqlite: '',
            mysql: 'LOCK IN SHARE MODE ',
            postgres: 'FOR SHARE ',
        });
        await db.batchWrite(
            [
                {
                    statement:
                        'DELETE FROM `share` WHERE `fsentry_id` = ? AND ' +
                        '`anyone` = 2 AND `issuer_user_id` = ? AND `expires_at` <= ?',
                    values: [fsentryId, issuerUserId, Date.now()],
                },
                {
                    statement:
                        'INSERT INTO `share` (`uid`, `issuer_user_id`, ' +
                        '`recipient_email`, `fsentry_id`, `anyone`, `mode`, ' +
                        '`data`, `link_nonce`, `expires_at`, ' +
                        '`entry_owner_user_id`, `applied_at`) ' +
                        'SELECT ?, ?, ?, `fsentries`.`id`, 2, ?, ?, ?, ?, ' +
                        '`fsentries`.`user_id`, CURRENT_TIMESTAMP FROM `fsentries` ' +
                        `WHERE \`fsentries\`.\`id\` = ? AND \`fsentries\`.\`user_id\` = ? ${lock}` +
                        db.upsertClause(
                            ['fsentry_id', 'anyone'],
                            [
                                'issuer_user_id',
                                ...(changes.expiresAt ? ['expires_at'] : []),
                                ...(rotate ? ['link_nonce'] : []),
                            ],
                        ),
                    values: [
                        uuidv4(),
                        issuerUserId,
                        '',
                        'upload',
                        '{}',
                        nonce,
                        whenNew.expiresAt,
                        fsentryId,
                        issuerUserId,
                        issuerUserId,
                        ...(changes.expiresAt ? [changes.expiresAt] : []),
                        ...(rotate ? [nonce] : []),
                    ],
                },
                {
                    statement:
                        (changed.length
                            ? 'INSERT INTO `share_uploads`'
                            : db.insertIgnoreInto('share_uploads')) +
                        ` (\`share_id\`, ${Object.values(UPLOAD_LINK_COLUMNS)
                            .map((column) => `\`${column}\``)
                            .join(', ')}) ` +
                        'SELECT `share`.`id`, ?, ?, ?, ? FROM `share` JOIN ' +
                        '`fsentries` ON `fsentries`.`id` = `share`.`fsentry_id` ' +
                        'WHERE `share`.`fsentry_id` = ? AND `share`.`anyone` = 2 ' +
                        'AND `fsentries`.`user_id` = ? ' +
                        (changed.length
                            ? db.upsertClause(
                                  ['share_id'],
                                  changed.map(([, column]) => column),
                              )
                            : db.insertIgnoreSuffix()),
                    values: [
                        ...Object.keys(UPLOAD_LINK_COLUMNS).map(
                            (name) => whenNew[name],
                        ),
                        fsentryId,
                        issuerUserId,
                        ...changed.map(([name]) => changes[name]),
                    ],
                },
            ],
            { retryLockConflicts: true, readCommitted: true },
        );
        const row = await this.getUploadLinkOn(fsentryId);
        if (!row || Number(row.issuer_user_id) !== Number(issuerUserId)) {
            return null;
        }
        // Whoever holds the link reads it again.
        await this.#markLinksRevoked([fsentryId]);
        return row;
    }

    /**
     * @param {number} fsentryId
     * @param {string} [entryUuid] The folder's uuid; looked up when omitted.
     */
    async deleteUploadLink(fsentryId, entryUuid) {
        const result = await this.clients.db.write(
            'DELETE FROM `share` WHERE `fsentry_id` = ? AND `anyone` = 2',
            [fsentryId],
        );
        if (result.anyRowsAffected) {
            await this.#markLinksRevoked(
                [fsentryId],
                entryUuid ? [entryUuid] : undefined,
            );
        }
        return result.anyRowsAffected;
    }

    /**
     * Give rows of links that take files their `upload`: limits and counts.
     * Rows of any other kind stay as they are.
     */
    async #withUploads(rows) {
        const ids = rows
            .filter((row) => Number(row.anyone) === 2)
            .map((row) => row.id);
        if (ids.length === 0) return rows;
        const found = await this.clients.db.pread(
            'SELECT * FROM `share_uploads` WHERE `share_id` IN ' +
                `(${ids.map(() => '?').join(', ')})`,
            ids,
        );
        const byShare = new Map(
            found.map((upload) => [Number(upload.share_id), uploadOf(upload)]),
        );
        return rows.flatMap((row) => {
            if (Number(row.anyone) !== 2) return [row];
            const upload = byShare.get(Number(row.id));
            return upload ? [{ ...row, upload }] : [];
        });
    }

    /** Reads of these nodes' links go to the primary, here and in peers. */
    async #markLinksRevoked(fsentryIds, entryUuids) {
        const ids = [...new Set(fsentryIds.map(Number))];
        let uuids = entryUuids?.length >= ids.length ? entryUuids : null;
        if (!uuids) {
            try {
                const rows = await this.clients.db.pread(
                    'SELECT `uuid` FROM `fsentries` WHERE `id` IN ' +
                        `(${ids.map(() => '?').join(', ')})`,
                    ids,
                );
                uuids = rows.map((row) => String(row.uuid));
            } catch (e) {
                console.warn('[share] link-revoke uuids not found:', e);
                uuids = entryUuids ?? [];
            }
        }
        try {
            await this.#applyLinksRevoked(ids, uuids);
        } catch (e) {
            console.warn('[share] link-revoke marker not set:', e);
        }
        // Peers still get the ids when the local half failed.
        try {
            this.clients.event.emit(
                'outer.share.linksRevoked',
                { fsentryIds: ids, uuids },
                {},
            );
        } catch (e) {
            console.warn('[share] link-revoke not sent to peers:', e);
        }
    }

    /** Local half of {@link #markLinksRevoked}; never emits. */
    async #applyLinksRevoked(fsentryIds, uuids) {
        const pipeline = this.clients.redis.pipeline();
        for (const key of [
            ...fsentryIds.map((id) => ShareStore.revokedLinkKey('id', id)),
            ...uuids.map((uuid) => ShareStore.revokedLinkKey('uuid', uuid)),
        ]) {
            pipeline.set(
                key,
                '1',
                'EX',
                ShareStore.REVOKED_LINK_PRIMARY_WINDOW_SECONDS,
            );
        }
        await pipeline.exec();
    }

    // -- Daily quota --------------------------------------------------
    // Counted in KV, not by querying `share`: the ceiling is on shares
    // *created*, so a COUNT of live rows would let a revoke recycle the slot.

    /**
     * @param {number} userId
     * @param {number} [amount]
     * @returns {Promise<number>} The count after incrementing
     */
    async incrementDailyShareCount(userId, amount = 1, scope = 'quota') {
        const { res } = await this.stores.kv.incr({
            key: this.#dailyQuotaKey(userId, scope),
            pathAndAmountMap: { count: amount },
            // Two days, so a counter written just before midnight still ages
            // out on its own.
            expireAt: Math.floor(Date.now() / 1000) + 2 * 24 * 60 * 60,
        });
        const count = /** @type {{ count?: unknown } | null} */ (res)?.count;
        return typeof count === 'number' ? count : amount;
    }

    /**
     * The attribution a write records: a new row is credited to the app asking
     * for it, a re-issued one per {@link #keptAttribution}.
     *
     * @param {{ data?: unknown } | null | undefined} prior
     * @param {string | null} issuerAppUid
     */
    #attribution(prior, issuerAppUid) {
        if (prior) return this.#keptAttribution(prior.data, issuerAppUid);
        return issuerAppUid ? { issuedByApp: issuerAppUid } : {};
    }

    /**
     * Who a re-issued share stays credited to: only the same app re-issuing
     * keeps it, so a share may lose attribution but never gain or switch it.
     */
    #keptAttribution(existingData, issuerAppUid) {
        return issuerAppUid && this.#recordedApp(existingData) === issuerAppUid
            ? { issuedByApp: issuerAppUid }
            : {};
    }

    /** The app a row's `data` credits, under either spelling, or undefined. */
    #recordedApp(data) {
        let parsed = data ?? {};
        if (typeof parsed === 'string') {
            // `data` is not always JSON on sqlite; `#normalizeRow` says so too.
            try {
                parsed = JSON.parse(parsed || '{}');
            } catch {
                parsed = {};
            }
        }
        // `issuerAppUid` is the older spelling, read in two other places.
        return parsed?.issuedByApp ?? parsed?.issuerAppUid;
    }

    /** @param {number} userId @param {string} scope */
    #dailyQuotaKey(userId, scope = 'quota') {
        const day = new Date().toISOString().slice(0, 10);
        return `share:${scope}:${userId}:${day}`;
    }

    // -- Internals ----------------------------------------------------

    #select(sql, params, primary) {
        return primary
            ? this.clients.db.pread(sql, params)
            : this.clients.db.read(sql, params);
    }

    /**
     * Record a held share, or move an existing one to a new mode. Keyed on
     * (holder, fsentry, issuer), so two people with manage rights keep their
     * own rows; one statement, so concurrent shares settle on one row.
     *
     * @param {'holder_user_id' | 'holder_group_id'} column
     * @param {number} holderId
     * @param {{
     *     issuerUserId: number;
     *     fsentryId: number;
     *     mode: string;
     *     recipientEmail: string;
     *     issuerAppUid: string | null;
     * }} input
     */
    async #upsertHeld(
        column,
        holderId,
        { issuerUserId, fsentryId, mode, recipientEmail, issuerAppUid },
    ) {
        const key = { fsentryId, issuerUserId };
        // No app asked, so there is nothing to keep and nothing to read for.
        const prior = issuerAppUid
            ? await this.#getHeld(column, holderId, key, false)
            : null;
        const data = JSON.stringify(this.#attribution(prior, issuerAppUid));
        await this.clients.db.write(
            'INSERT INTO `share` (`uid`, `issuer_user_id`, `recipient_email`, ' +
                `\`${column}\`, \`fsentry_id\`, \`mode\`, \`data\`, ` +
                '`entry_owner_user_id`, `applied_at`) ' +
                'VALUES (?, ?, ?, ?, ?, ?, ?, ' +
                '(SELECT `user_id` FROM `fsentries` WHERE `id` = ?), ' +
                'CURRENT_TIMESTAMP) ' +
                this.clients.db.upsertClause(
                    [column, 'fsentry_id', 'issuer_user_id'],
                    ['mode', 'data'],
                ),
            [
                uuidv4(),
                issuerUserId,
                recipientEmail,
                holderId,
                fsentryId,
                mode,
                data,
                fsentryId,
                mode,
                data,
            ],
        );
        // The upsert may have kept an existing row's uid and created_at, and
        // `entry_owner_user_id` is a subquery's; only the primary knows them.
        return this.#getHeld(column, holderId, key, true);
    }

    /**
     * @param {'holder_user_id' | 'holder_group_id'} column
     * @param {number} holderId
     * @param {{ fsentryId: number; issuerUserId: number }} key
     * @param {boolean} primary
     */
    async #getHeld(column, holderId, { fsentryId, issuerUserId }, primary) {
        const rows = await this.#select(
            `SELECT * FROM \`share\` WHERE \`${column}\` = ? AND ` +
                '`fsentry_id` = ? AND `issuer_user_id` = ? LIMIT 1',
            [holderId, fsentryId, issuerUserId],
            primary,
        );
        return this.#normalizeRow(rows[0]) ?? null;
    }

    /**
     * @param {'holder_user_id' | 'holder_group_id'} column
     * @param {number} holderId
     * @param {{ fsentryId: number; issuerUserId: number | null }} key
     */
    async #deleteHeld(column, holderId, { fsentryId, issuerUserId }) {
        const scoped = issuerUserId !== null && issuerUserId !== undefined;
        const result = await this.clients.db.write(
            `DELETE FROM \`share\` WHERE \`${column}\` = ? AND \`fsentry_id\` = ?` +
                (scoped ? ' AND `issuer_user_id` = ?' : ''),
            scoped
                ? [holderId, fsentryId, issuerUserId]
                : [holderId, fsentryId],
        );
        return result.anyRowsAffected;
    }

    /**
     * Share rows on a directory and everything beneath it, narrowed by `where`.
     *
     * @param {number} fsentryId
     * @param {string} where
     * @param {boolean} [primary]
     */
    async #listSubtree(fsentryId, where, primary = false) {
        const rows = await this.#select(
            this.#subtreeCte() +
                'SELECT `share`.* FROM `share` ' +
                'JOIN `subtree` ON `share`.`fsentry_id` = `subtree`.`id` ' +
                where +
                'ORDER BY `share`.`id`',
            [fsentryId],
            primary,
        );
        return rows.map((r) => this.#normalizeRow(r));
    }

    /** The recursive walk of a directory's row ids, by parent linkage. */
    #subtreeCte() {
        return (
            'WITH RECURSIVE `subtree`(`id`) AS (' +
            'SELECT `id` FROM `fsentries` WHERE `id` = ? ' +
            'UNION ALL ' +
            'SELECT `f`.`id` FROM `fsentries` `f` ' +
            'JOIN `subtree` `s` ON `f`.`parent_id` = `s`.`id`' +
            ') '
        );
    }

    /** @param {number} [limit] */
    #pageSize(limit) {
        return clampLimit(limit, {
            fallback: DEFAULT_PAGE_SIZE,
            cap: MAX_PAGE_SIZE,
        });
    }

    /**
     * The id a keyset page resumes after; 0 for the first page. A cursor
     * without a usable id is refused rather than read as page one, which would
     * silently restart a client's iteration from the top.
     */
    #afterId(cursor) {
        return (
            openIdCursor(cursor, this.config.jwt_secret_v2, {
                label: 'share cursor',
                strict: true,
            }) ?? 0
        );
    }

    /**
     * The app recorded on a row, as a SQL expression over its `data`. Two
     * spellings in the wild — pending rows were written with `issuerAppUid`
     * before the keys were unified on `issuedByApp`, and claiming carries
     * `data` forward — so both are read, matching the service-side reader.
     *
     * The column is typed JSON on mysql and postgres, but sqlite stores
     * whatever it was handed and legacy rows carry plain strings — extracting
     * from one of those aborts the whole query, so there the read is guarded.
     */
    #issuedByAppExpr() {
        const extracts = ['issuedByApp', 'issuerAppUid'].map((key) =>
            this.clients.db.jsonTextExtract('`data`', [key]),
        );
        const coalesced = `COALESCE(${extracts.join(', ')})`;
        return this.clients.db.case({
            sqlite: `CASE WHEN json_valid(\`data\`) THEN ${coalesced} END`,
            otherwise: coalesced,
        });
    }

    /**
     * `WHERE` fragment scoping a listing to one app. `undefined` means every
     * app, `null` the rows no app issued.
     *
     * @param {string | null | undefined} appUid
     */
    #appFilter(appUid) {
        if (appUid === undefined) return { sql: '', params: [] };
        const expr = this.#issuedByAppExpr();
        if (appUid === null) return { sql: ` AND ${expr} IS NULL`, params: [] };
        return { sql: ` AND ${expr} = ?`, params: [appUid] };
    }

    /**
     * `WHERE` fragment leaving out links nobody can open: expired ones, and
     * every link of a kind that is off for the owner.
     *
     * @param {number} ownerId
     */
    #openLinkFilter(ownerId) {
        const { publicLinks, uploadLinks } = fileLibraryFor(
            this.config,
            ownerId,
        );
        if (!publicLinks && !uploadLinks) {
            return { sql: ' AND `link_nonce` IS NULL', params: [] };
        }
        let off = '';
        if (!uploadLinks) off = ' AND (`anyone` IS NULL OR `anyone` = 1)';
        if (!publicLinks) off = ' AND (`link_nonce` IS NULL OR `anyone` = 2)';
        return {
            sql: ` AND (\`expires_at\` IS NULL OR \`expires_at\` > ?)${off}`,
            params: [Date.now()],
        };
    }

    /** Both halves of `listOutbound`, projected onto their issuing app. */
    #outboundApps(userId) {
        const own = this.clients.db.nullCoalesce(this.#issuedByAppExpr(), "''");
        const open = this.#openLinkFilter(userId);
        return {
            sql:
                `SELECT ${own} AS \`app_uid\` FROM \`share\` WHERE ` +
                `\`issuer_user_id\` = ? AND \`fsentry_id\` IS NOT NULL${open.sql} ` +
                `UNION ALL SELECT ${own} AS \`app_uid\` FROM \`share\` WHERE ` +
                `\`entry_owner_user_id\` = ? AND \`issuer_user_id\` <> ?${open.sql}`,
            params: [userId, ...open.params, userId, userId, ...open.params],
        };
    }

    #normalizeRow(row) {
        if (!row) return null;
        if (typeof row.data === 'string') {
            try {
                row.data = JSON.parse(row.data);
            } catch {
                /* keep string */
            }
        }
        // Postgres reads a bigint back as a string.
        if (row.expires_at != null) row.expires_at = Number(row.expires_at);
        return row;
    }
}
