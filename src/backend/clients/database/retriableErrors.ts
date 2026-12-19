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

/** Error code set by the pool-acquisition timeout in SQLBatcher. */
export const POOL_ACQUIRE_TIMEOUT = 'POOL_ACQUIRE_TIMEOUT';

const RETRIABLE_ERROR_CODES = new Set([
    'PROTOCOL_CONNECTION_LOST',
    'PROTOCOL_SEQUENCE_TIMEOUT',
    'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
    'ECONNRESET',
    'ETIMEDOUT',
    'EPIPE',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EAI_AGAIN',
    POOL_ACQUIRE_TIMEOUT,
    'ER_CLIENT_INTERACTION_TIMEOUT',
]);

const RETRIABLE_ERROR_MESSAGES = [
    'Connection lost',
    'read ECONNRESET',
    'ETIMEDOUT',
];

/**
 * Failures where the statement provably never reached the server, so a retry
 * can never double-apply it — safe even for writes. Anything that can occur
 * after the statement was sent (resets, protocol drops) is deliberately
 * excluded: the server may have committed before the connection died.
 */
const NEVER_SENT_ERROR_CODES = new Set([
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EAI_AGAIN',
    POOL_ACQUIRE_TIMEOUT,
    // The server closed the pooled connection for inactivity before the
    // statement arrived, so nothing ran.
    'ER_CLIENT_INTERACTION_TIMEOUT',
]);

/**
 * Failures the server itself rolled back before returning. The statement did
 * reach the database, so this is not `NEVER_SENT`, but it left no effect —
 * which makes a retry just as safe for writes.
 *
 * Only true for a _single_ statement, or a transaction the client rolls back
 * whole on any failure (`batchWrite`): under autocommit each statement is its
 * own transaction. Retrying a multi-statement string on one of these would
 * re-run the statements that already committed ahead of the failure.
 */
const ROLLED_BACK_ERROR_CODES = new Set([
    // Deadlock — InnoDB picked this transaction as the victim and undid it.
    // MySQL's own message for it is "try restarting transaction".
    'ER_LOCK_DEADLOCK',
    // Lock wait timeout. Rolls back the statement rather than the transaction
    // unless innodb_rollback_on_timeout is set — the same thing when the
    // transaction is one statement.
    'ER_LOCK_WAIT_TIMEOUT',
    // PostgreSQL: serialization failure, deadlock, lock not available.
    '40001',
    '40P01',
    '55P03',
]);

const errorCode = (error: unknown): string | undefined =>
    (error as { code?: string } | null)?.code;

/**
 * Transient connection-level failures worth retrying — but only for statements
 * that are safe to run twice (reads). Row-level errors (duplicate key,
 * constraint violations) are deterministic and never match.
 */
export const isRetriableError = (error: unknown): boolean => {
    const code = errorCode(error);
    if (code && RETRIABLE_ERROR_CODES.has(code)) return true;
    // The server answered; its message can quote text such as "Connection lost".
    if (code?.startsWith('ER_')) return false;

    const msg = String((error as Error)?.message ?? '');
    return RETRIABLE_ERROR_MESSAGES.some((m) => msg.includes(m));
};

export const isNeverSentError = (error: unknown): boolean => {
    const code = errorCode(error);
    return Boolean(code && NEVER_SENT_ERROR_CODES.has(code));
};

/**
 * Lock-contention failures the server rolled back on its own. Safe to retry a
 * single statement on, writes included — see `ROLLED_BACK_ERROR_CODES` for the
 * one-statement precondition.
 */
export const isRolledBackError = (error: unknown): boolean => {
    const code = errorCode(error);
    return Boolean(code && ROLLED_BACK_ERROR_CODES.has(code));
};

/** Tries at a batch sent with `retryLockConflicts`, the first included. */
export const LOCK_CONFLICT_TRIES = 3;
const LOCK_CONFLICT_BACKOFF_MS = 25;

/**
 * `run` again, after a short backoff, while it fails on a lock conflict the
 * database rolled back, up to `LOCK_CONFLICT_TRIES` tries. Throws the last
 * failure. `run` must be safe to repeat from the start.
 */
export const retryLockConflicts = async <T>(
    run: () => Promise<T>,
): Promise<T> => {
    for (let tries = 1; ; tries++) {
        try {
            return await run();
        } catch (e) {
            if (!isRolledBackError(e) || tries >= LOCK_CONFLICT_TRIES) throw e;
        }
        await new Promise((resolve) =>
            setTimeout(resolve, LOCK_CONFLICT_BACKOFF_MS * tries),
        );
    }
};
