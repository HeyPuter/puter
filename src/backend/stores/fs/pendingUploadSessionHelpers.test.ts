/**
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

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type {
    PendingUploadCreateInput,
    PendingUploadSession,
} from './FSEntry.js';
import {
    groupByPendingUploadSessionPartition,
    isPendingUploadSession,
    normalizePendingUploadSession,
    PENDING_UPLOAD_SESSION_PARTITIONS,
    toPendingUploadSession,
    PENDING_UPLOAD_SESSION_RETENTION_SECONDS,
    toPendingUploadSessionRecordExpirySeconds,
    toPendingUploadSessionKey,
    toPendingUploadSessionPartition,
    withPendingUploadSessionStatus,
} from './pendingUploadSessionHelpers.js';

const createInput: PendingUploadCreateInput = {
    sessionId: 'session-1',
    userId: 42,
    appId: null,
    parentUid: 'parent-uid',
    parentPath: '/alice/Documents',
    targetName: 'a.txt',
    targetPath: '/alice/Documents/a.txt',
    overwriteTargetUid: null,
    contentType: 'text/plain',
    size: 11,
    checksumSha256: null,
    uploadMode: 'single',
    multipartUploadId: null,
    multipartPartSize: null,
    multipartPartCount: null,
    storageProvider: 's3',
    bucket: 'puter-local',
    bucketRegion: 'us-west-2',
    objectKey: 'object-key-1',
    metadataJson: '{}',
    expiresAt: 1_700_000_000_000,
};

const session = (over: Partial<PendingUploadSession> = {}) => ({
    ...toPendingUploadSession(createInput, 1_699_999_000_000),
    ...over,
});

describe('toPendingUploadSessionKey', () => {
    it('keeps the stored key format', () => {
        // Golden value: a change here strands every live session.
        expect(toPendingUploadSessionKey('abc')).toBe(
            'prodfsv2:upload-session:abc',
        );
    });
});

describe('toPendingUploadSessionPartition', () => {
    it('maps a session id to the same partition every time', () => {
        // Golden values: a change here strands every live session.
        expect(toPendingUploadSessionPartition('abc')).toBe(
            'upload-session-10',
        );
        expect(
            toPendingUploadSessionPartition(
                '5d4adce0-a381-4982-9c02-6e2540026238',
            ),
        ).toBe('upload-session-6');
    });

    it('spreads session ids across every partition', () => {
        const seen = new Set(
            Array.from({ length: 2000 }, () =>
                toPendingUploadSessionPartition(randomUUID()),
            ),
        );
        expect(seen).toEqual(
            new Set(
                Array.from(
                    { length: PENDING_UPLOAD_SESSION_PARTITIONS },
                    (_, i) => `upload-session-${i}`,
                ),
            ),
        );
    });
});

describe('groupByPendingUploadSessionPartition', () => {
    it('groups values by their session partition, keeping order within one', () => {
        const ids = Array.from({ length: 50 }, () => randomUUID());
        const groups = groupByPendingUploadSessionPartition(
            ids.map((sessionId) => ({ sessionId })),
            (value) => value.sessionId,
        );

        expect(new Set(groups.map(([partition]) => partition)).size).toBe(
            groups.length,
        );
        for (const [partition, values] of groups) {
            for (const { sessionId } of values) {
                expect(toPendingUploadSessionPartition(sessionId)).toBe(
                    partition,
                );
            }
            const order = values.map(({ sessionId }) => ids.indexOf(sessionId));
            expect(order).toEqual([...order].sort((a, b) => a - b));
        }
        expect(groups.flatMap(([, values]) => values)).toHaveLength(ids.length);
    });
});

describe('toPendingUploadSessionRecordExpirySeconds', () => {
    it('keeps the record past the session, in whole seconds', () => {
        const kept = PENDING_UPLOAD_SESSION_RETENTION_SECONDS;
        expect(toPendingUploadSessionRecordExpirySeconds(1500)).toBe(2 + kept);
        expect(toPendingUploadSessionRecordExpirySeconds(2000)).toBe(2 + kept);
    });

    it('counts a non-positive expiry as the first second', () => {
        const kept = PENDING_UPLOAD_SESSION_RETENTION_SECONDS;
        expect(toPendingUploadSessionRecordExpirySeconds(0)).toBe(1 + kept);
        expect(toPendingUploadSessionRecordExpirySeconds(-5000)).toBe(1 + kept);
    });
});

describe('toPendingUploadSession', () => {
    it('starts a session pending with matching timestamps and no consumption', () => {
        const now = 1_699_999_000_000;
        const built = toPendingUploadSession(createInput, now);

        expect(built).toMatchObject({
            id: 0,
            sessionId: 'session-1',
            userId: 42,
            targetPath: '/alice/Documents/a.txt',
            objectKey: 'object-key-1',
            status: 'pending',
            failureReason: null,
            createdAt: now,
            updatedAt: now,
            expiresAt: createInput.expiresAt,
            consumedAt: null,
            completedAt: null,
        });
    });

    it('defaults the reservation fields to null when none was taken', () => {
        const built = toPendingUploadSession(createInput, 1_699_999_000_000);
        expect(built.reservationOwnerId).toBeNull();
        expect(built.reservedBytes).toBeNull();
    });

    it('carries the reservation fields through when a lease was taken', () => {
        const built = toPendingUploadSession(
            { ...createInput, reservationOwnerId: 42, reservedBytes: 11 },
            1_699_999_000_000,
        );
        expect(built.reservationOwnerId).toBe(42);
        expect(built.reservedBytes).toBe(11);
    });
});

describe('isPendingUploadSession', () => {
    it('accepts a well-formed session', () => {
        expect(isPendingUploadSession(session())).toBe(true);
    });

    it.each([
        ['null', null],
        ['undefined', undefined],
        ['a string', 'session'],
        ['a number', 7],
        ['an array', [session()]],
    ])('rejects %s', (_label, value) => {
        expect(isPendingUploadSession(value)).toBe(false);
    });

    it.each([
        'sessionId',
        'userId',
        'status',
        'expiresAt',
        'objectKey',
        'parentPath',
        'targetPath',
    ])('rejects an object missing %s', (field) => {
        const candidate: Record<string, unknown> = { ...session() };
        delete candidate[field];
        expect(isPendingUploadSession(candidate)).toBe(false);
    });

    it('rejects a session whose userId arrived as a string', () => {
        expect(isPendingUploadSession(session({ userId: '42' as never }))).toBe(
            false,
        );
    });
});

describe('normalizePendingUploadSession', () => {
    it('returns null for anything that is not a session', () => {
        expect(normalizePendingUploadSession({ nope: true }, 'x')).toBeNull();
        expect(normalizePendingUploadSession(null, 'x')).toBeNull();
    });

    it('forces the session id to the key it was read under', () => {
        const stored = session({ sessionId: 'stale-id' });
        expect(
            normalizePendingUploadSession(stored, 'session-1')?.sessionId,
        ).toBe('session-1');
    });

    it('defaults missing bookkeeping fields to a coherent shape', () => {
        const before = Date.now();
        const stored: Record<string, unknown> = { ...session() };
        delete stored.id;
        delete stored.createdAt;
        delete stored.updatedAt;
        stored.failureReason = 12;
        stored.consumedAt = 'nope';
        stored.completedAt = null;

        const normalized = normalizePendingUploadSession(stored, 'session-1');

        expect(normalized).not.toBeNull();
        expect(normalized?.id).toBe(0);
        expect(normalized?.failureReason).toBeNull();
        expect(normalized?.consumedAt).toBeNull();
        expect(normalized?.completedAt).toBeNull();
        expect(normalized?.createdAt).toBeGreaterThanOrEqual(before);
        // updatedAt falls back to createdAt, not to a second `Date.now()`.
        expect(normalized?.updatedAt).toBe(normalized?.createdAt);
    });

    it('preserves numeric timestamps that were already stored', () => {
        const stored = session({
            id: 9,
            createdAt: 100,
            updatedAt: 200,
            consumedAt: 300,
            completedAt: 400,
            failureReason: 'boom',
        });

        expect(
            normalizePendingUploadSession(stored, 'session-1'),
        ).toMatchObject({
            id: 9,
            createdAt: 100,
            updatedAt: 200,
            consumedAt: 300,
            completedAt: 400,
            failureReason: 'boom',
        });
    });

    it('defaults missing or non-numeric reservation fields to null', () => {
        const stored: Record<string, unknown> = { ...session() };
        delete stored.reservationOwnerId;
        stored.reservedBytes = 'nope';

        const normalized = normalizePendingUploadSession(stored, 'session-1');
        expect(normalized?.reservationOwnerId).toBeNull();
        expect(normalized?.reservedBytes).toBeNull();
    });

    it('preserves numeric reservation fields — a pre-lease session has neither', () => {
        const stored = session({ reservationOwnerId: 7, reservedBytes: 42 });
        const normalized = normalizePendingUploadSession(stored, 'session-1');
        expect(normalized?.reservationOwnerId).toBe(7);
        expect(normalized?.reservedBytes).toBe(42);
    });
});

describe('withPendingUploadSessionStatus', () => {
    it('marks completion by stamping consumedAt and completedAt and clearing the reason', () => {
        const now = 1_700_000_500_000;
        const updated = withPendingUploadSessionStatus(
            session({ failureReason: 'earlier attempt' }),
            'completed',
            'ignored',
            now,
        );

        expect(updated).toMatchObject({
            status: 'completed',
            failureReason: null,
            updatedAt: now,
            consumedAt: now,
            completedAt: now,
        });
    });

    it.each(['failed', 'aborted'] as const)(
        'records the reason for a %s session without consuming it',
        (status) => {
            const now = 1_700_000_600_000;
            const updated = withPendingUploadSessionStatus(
                session(),
                status,
                'upload expired',
                now,
            );

            expect(updated).toMatchObject({
                status,
                failureReason: 'upload expired',
                updatedAt: now,
                consumedAt: null,
                completedAt: null,
            });
        },
    );

    it('re-stamping pending only bumps updatedAt and leaves the reason alone', () => {
        const now = 1_700_000_700_000;
        const updated = withPendingUploadSessionStatus(
            session({ failureReason: 'transient' }),
            'pending',
            'ignored',
            now,
        );

        expect(updated).toMatchObject({
            status: 'pending',
            failureReason: 'transient',
            updatedAt: now,
        });
    });
});
