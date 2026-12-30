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

/** A queued task as a sweep sees it on the read replica. */
export interface DueTask {
    kind: string;
    subject: string;
}

/** The claimed row, read on the primary right after the claim. */
export interface ClaimedTask {
    payload: string | null;
    state: string | null;
    attempts: number;
}

export interface TaskClaim {
    token: string;
    owner: string;
    leaseMs: number;
}

/** `last_error` of a task that its own run put off. */
const POSTPONED = 'postponed';

/**
 * Persistence for `background_tasks`: work queued once per (namespace, kind,
 * subject) and held by one run at a time. Lease times compare the primary's
 * clock (`nowMsExpr`), never a node's, and every write after the claim is
 * fenced on the run's lease token.
 */
export class BackgroundTaskStore extends PuterStore {
    /**
     * Queue the task, due `delayMs` from now. A row already queued keeps its
     * payload; one still waiting for its first run moves up if this is sooner,
     * and with `wake` so does one that was put off.
     */
    async enqueue(
        namespace: string,
        kind: string,
        subject: string,
        payload: string,
        {
            delayMs = 0,
            wake = false,
        }: { delayMs?: number; wake?: boolean } = {},
    ): Promise<void> {
        const db = this.clients.db;
        const now = Date.now();
        const dueAt = `${db.nowMsExpr()} + ?`;
        const inserted = await db.write(
            `${db.insertIgnoreInto('background_tasks')} ` +
                '(`namespace`, `kind`, `subject`, `payload`, `attempts`, `next_attempt_at`, `created_at`, `updated_at`) ' +
                `VALUES (?, ?, ?, ?, 0, ${dueAt}, ?, ?)${db.insertIgnoreSuffix()}`,
            [namespace, kind, subject, payload, delayMs, now, now],
        );
        if (inserted.anyRowsAffected) return;
        // Never a failed task: its wait is the backoff.
        const mayMove = wake
            ? `(\`attempts\` = 0 OR \`last_error\` = '${POSTPONED}')`
            : '`attempts` = 0 AND `last_error` IS NULL';
        await db.write(
            `UPDATE \`background_tasks\` SET \`next_attempt_at\` = ${dueAt}, \`updated_at\` = ? ` +
                'WHERE `namespace` = ? AND `kind` = ? AND `subject` = ? ' +
                `AND ${mayMove} AND \`lease_token\` IS NULL ` +
                `AND \`next_attempt_at\` > ${dueAt}`,
            [delayMs, now, namespace, kind, subject, delayMs],
        );
    }

    /**
     * Tasks of `kinds` that are due and unheld, oldest first, from the replica.
     * Only a hint for which ones to try claiming.
     */
    async listDue(
        namespace: string,
        kinds: readonly string[],
        limit: number,
    ): Promise<DueTask[]> {
        if (kinds.length === 0 || limit <= 0) return [];
        const db = this.clients.db;
        const now = db.nowMsExpr();
        const rows = await db.read(
            'SELECT `kind`, `subject` FROM `background_tasks` ' +
                `WHERE \`namespace\` = ? AND \`next_attempt_at\` <= ${now} ` +
                `AND (\`lease_until\` IS NULL OR \`lease_until\` < ${now}) ` +
                `AND \`kind\` IN (${kinds.map(() => '?').join(', ')}) ` +
                'ORDER BY `next_attempt_at` LIMIT ?',
            [namespace, ...kinds, limit],
        );
        return rows.map((row) => ({
            kind: String(row.kind),
            subject: String(row.subject),
        }));
    }

    /** Take the lease if the task is due and nobody holds it. */
    async claim(
        namespace: string,
        kind: string,
        subject: string,
        claim: TaskClaim,
    ): Promise<boolean> {
        const db = this.clients.db;
        const now = db.nowMsExpr();
        const result = await db.write(
            'UPDATE `background_tasks` ' +
                `SET \`lease_until\` = ${now} + ?, \`lease_token\` = ?, \`lease_owner\` = ?, \`updated_at\` = ? ` +
                'WHERE `namespace` = ? AND `kind` = ? AND `subject` = ? ' +
                `AND \`next_attempt_at\` <= ${now} ` +
                `AND (\`lease_until\` IS NULL OR \`lease_until\` < ${now})`,
            [
                claim.leaseMs,
                claim.token,
                claim.owner,
                Date.now(),
                namespace,
                kind,
                subject,
            ],
        );
        return result.anyRowsAffected;
    }

    /** The row `token` holds, read on the primary; null once it lost it. */
    async readClaimed(
        namespace: string,
        kind: string,
        subject: string,
        token: string,
    ): Promise<ClaimedTask | null> {
        const [row] = await this.clients.db.pread(
            'SELECT `payload`, `state`, `attempts` FROM `background_tasks` ' +
                'WHERE `namespace` = ? AND `kind` = ? AND `subject` = ? AND `lease_token` = ?',
            [namespace, kind, subject, token],
        );
        if (!row) return null;
        return {
            payload: row.payload === null ? null : String(row.payload),
            state: row.state === null ? null : String(row.state),
            attempts: Number(row.attempts),
        };
    }

    /** Extend the lease. False once another run holds the task. */
    async renew(
        namespace: string,
        kind: string,
        subject: string,
        token: string,
        leaseMs: number,
    ): Promise<boolean> {
        const db = this.clients.db;
        const result = await db.write(
            `UPDATE \`background_tasks\` SET \`lease_until\` = ${db.nowMsExpr()} + ?, \`updated_at\` = ? ` +
                'WHERE `namespace` = ? AND `kind` = ? AND `subject` = ? AND `lease_token` = ?',
            [leaseMs, Date.now(), namespace, kind, subject, token],
        );
        return result.anyRowsAffected;
    }

    /** Store the run's state JSON. False once another run holds the task. */
    async saveState(
        namespace: string,
        kind: string,
        subject: string,
        token: string,
        state: string,
    ): Promise<boolean> {
        const result = await this.clients.db.write(
            'UPDATE `background_tasks` SET `state` = ?, `updated_at` = ? ' +
                'WHERE `namespace` = ? AND `kind` = ? AND `subject` = ? AND `lease_token` = ?',
            [state, Date.now(), namespace, kind, subject, token],
        );
        return result.anyRowsAffected;
    }

    /** The work is done: drop the row. False once another run holds the task. */
    async complete(
        namespace: string,
        kind: string,
        subject: string,
        token: string,
    ): Promise<boolean> {
        const result = await this.clients.db.write(
            'DELETE FROM `background_tasks` ' +
                'WHERE `namespace` = ? AND `kind` = ? AND `subject` = ? AND `lease_token` = ?',
            [namespace, kind, subject, token],
        );
        return result.anyRowsAffected;
    }

    /** Drop the task unless a run holds it. */
    async cancel(
        namespace: string,
        kind: string,
        subject: string,
    ): Promise<void> {
        await this.clients.db.write(
            'DELETE FROM `background_tasks` ' +
                'WHERE `namespace` = ? AND `kind` = ? AND `subject` = ? AND `lease_token` IS NULL',
            [namespace, kind, subject],
        );
    }

    /**
     * Give the task up, due again `delayMs` from now. With `error` the attempt
     * counts as failed; without, the run was only cut short, or put it off if
     * `postponed`. False once another run holds the task.
     */
    async release(
        namespace: string,
        kind: string,
        subject: string,
        token: string,
        {
            delayMs,
            error,
            postponed = false,
        }: { delayMs: number; error: string | null; postponed?: boolean },
    ): Promise<boolean> {
        const db = this.clients.db;
        const failed = error === null ? '' : '`attempts` = `attempts` + 1, ';
        const result = await db.write(
            `UPDATE \`background_tasks\` SET ${failed}\`last_error\` = ?, ` +
                `\`next_attempt_at\` = ${db.nowMsExpr()} + ?, \`lease_until\` = NULL, ` +
                '`lease_token` = NULL, `lease_owner` = NULL, `updated_at` = ? ' +
                'WHERE `namespace` = ? AND `kind` = ? AND `subject` = ? AND `lease_token` = ?',
            [
                error ?? (postponed ? POSTPONED : null),
                delayMs,
                Date.now(),
                namespace,
                kind,
                subject,
                token,
            ],
        );
        return result.anyRowsAffected;
    }
}
