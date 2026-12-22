import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import { OIDCStore } from './OIDCStore.js';

type OidcRow = {
    user_id: number;
    provider: string;
    provider_sub: string;
};

const createPostgresUniqueError = (): Error & { code: string } => {
    return Object.assign(
        new Error(
            'duplicate key value violates unique constraint "idx_user_oidc_providers_provider_sub_unique"',
        ),
        { code: '23505' },
    );
};

const createStore = (rows: readonly OidcRow[]) => {
    const db = {
        booleanLiteral: String,
        write: vi.fn(
            async (
                _sql: string,
                _params: readonly unknown[],
            ): Promise<void> => {
                throw createPostgresUniqueError();
            },
        ),
        pread: vi.fn(
            async (
                _sql: string,
                _params: readonly unknown[],
            ): Promise<readonly OidcRow[]> => rows,
        ),
    };
    const store = new OIDCStore({}, { db });

    return { db, store };
};

describe('OIDCStore', () => {
    it('links a numeric sub as a string', async () => {
        const { db, store } = createStore([
            { user_id: 1, provider: 'p', provider_sub: '42' },
        ]);
        await store.link(1, 'p', 42);
        expect(db.write).toHaveBeenLastCalledWith(expect.any(String), [
            1,
            'p',
            '42',
            null,
        ]);
    });

    it('looks up a string or numeric sub and refuses other shapes', async () => {
        const row = { user_id: 1, provider: 'p', provider_sub: '42' };
        const { db, store } = createStore([row]);

        await expect(
            store.getByProviderSub('p', 42, { primary: true }),
        ).resolves.toEqual(row);
        expect(db.pread).toHaveBeenLastCalledWith(expect.any(String), [
            'p',
            '42',
        ]);

        db.pread.mockClear();
        for (const sub of [true, ['42'], { sub: '42' }, null]) {
            await expect(
                store.getByProviderSub('p', sub, { primary: true }),
            ).resolves.toBeNull();
        }
        expect(db.pread).not.toHaveBeenCalled();
    });

    // What MySQL's case- and accent-insensitive collation answers.
    it('takes a link under another spelling of the sub for no link', async () => {
        const { store } = createStore([
            { user_id: 1, provider: 'p', provider_sub: 'AbC' },
        ]);
        await expect(
            store.getByProviderSub('p', 'abc', { primary: true }),
        ).resolves.toBeNull();
        await expect(
            store.getLinkHoldingAddress('p', 'abc', 'a@test.local'),
        ).resolves.toBeNull();
        await expect(
            store.linkWhileAddress(1, 'p', 'abc', 'a@test.local'),
        ).resolves.toBe(false);
        await expect(store.link(1, 'p', 'abc')).rejects.toMatchObject({
            statusCode: 409,
        });
    });

    it('treats a Postgres unique violation as idempotent for an existing same-user link', async () => {
        const { db, store } = createStore([
            {
                user_id: 123,
                provider: 'test-provider',
                provider_sub: 'subject-1',
            },
        ]);

        await expect(
            store.link(123, 'test-provider', 'subject-1'),
        ).resolves.toBeUndefined();

        expect(db.pread).toHaveBeenCalledWith(
            expect.stringContaining('user_oidc_providers'),
            ['test-provider', 'subject-1'],
        );
    });

    // The bare parent code is how some sqlite drivers report every constraint
    // failure, NOT NULL and FK included.
    it.each([
        [
            'a NOT NULL failure under the bare sqlite constraint code',
            Object.assign(
                new Error(
                    'NOT NULL constraint failed: user_oidc_providers.provider_sub',
                ),
                { code: 'SQLITE_CONSTRAINT' },
            ),
        ],
        [
            'a foreign-key failure',
            Object.assign(new Error('FOREIGN KEY constraint failed'), {
                code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
            }),
        ],
    ])(
        'rethrows %s instead of reporting an existing link',
        async (_label, failure) => {
            const { db, store } = createStore([
                {
                    user_id: 123,
                    provider: 'test-provider',
                    provider_sub: 'subject-1',
                },
            ]);
            db.write.mockRejectedValueOnce(failure);

            await expect(
                store.link(123, 'test-provider', 'subject-1'),
            ).rejects.toBe(failure);
        },
    );

    it('rejects a Postgres unique violation for an existing different-user link', async () => {
        const { store } = createStore([
            {
                user_id: 456,
                provider: 'test-provider',
                provider_sub: 'subject-1',
            },
        ]);

        await expect(
            store.link(123, 'test-provider', 'subject-1'),
        ).rejects.toMatchObject({
            statusCode: 409,
            legacyCode: 'conflict',
        });

        // Neither the other account's id nor the raw provider subject.
        const error = await store
            .link(123, 'test-provider', 'subject-1')
            .catch((e: Error) => e);
        expect(error.message).not.toContain('456');
        expect(error.message).not.toContain('subject-1');
    });
});

describe('OIDCStore address checks outside latin1', () => {
    // No account can hold it, and MySQL fails the comparison instead of
    // matching nothing.
    const email = 'jos\u00e9.\u0142ukasz@example.com';

    it('getLinkHoldingAddress answers no holder without a query', async () => {
        const { db, store } = createStore([
            { user_id: 1, provider: 'p', provider_sub: 's' },
        ]);
        await expect(
            store.getLinkHoldingAddress('p', 's', email),
        ).resolves.toBeNull();
        expect(db.pread).not.toHaveBeenCalled();
    });

    it('linkWhileAddress links nothing without a query', async () => {
        const { db, store } = createStore([]);
        await expect(
            store.linkWhileAddress(1, 'p', 's', email),
        ).resolves.toBe(false);
        expect(db.write).not.toHaveBeenCalled();
        expect(db.pread).not.toHaveBeenCalled();
    });
});

describe('OIDCStore.link behind a lagging replica', () => {
    let server: PuterServer;

    beforeAll(async () => {
        server = await setupTestServer();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const makeUser = async () => {
        const username = `oidc-${Math.random().toString(36).slice(2, 10)}`;
        return server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
        });
    };

    it('refuses an identity linked to another account the replica has not seen yet', async () => {
        const owner = await makeUser();
        const other = await makeUser();
        const sub = `sub-${uuidv4()}`;
        await server.stores.oidc.link(owner.id, 'test-provider', sub);

        // sqlite's pread delegates to read, so the primary is pinned to the
        // real one while replica reads of the link table come back empty.
        const db = server.clients.db;
        const realRead = db.read.bind(db);
        const pread = vi.spyOn(db, 'pread').mockImplementation(realRead);
        const read = vi
            .spyOn(db, 'read')
            .mockImplementation(async (q, p) =>
                /FROM `user_oidc_providers`/u.test(q) ? [] : realRead(q, p),
            );
        try {
            await expect(
                server.stores.oidc.link(other.id, 'test-provider', sub),
            ).rejects.toMatchObject({ statusCode: 409 });
        } finally {
            read.mockRestore();
            pread.mockRestore();
        }
    });
});
