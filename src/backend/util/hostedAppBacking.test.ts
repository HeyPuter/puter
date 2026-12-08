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

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { PuterServer } from '../server.js';
import { setupTestServer } from '../testUtil.js';
import { generateDefaultFsentries } from './userProvisioning.js';
import {
    buildHostedBackingDenial,
    buildHostedSubdomainIndexUrlCandidates,
    extractPuterHostedSubdomain,
    hostedIndexUrlBackingsAreUnavailable,
    resolveCustomHostSubdomain,
} from './hostedAppBacking.js';

// Pure-unit companion to the integration coverage in
// `AppDriver.test.ts` / `SuggestedAppsService.test.ts`. Those prove the
// guard is wired into each launch-metadata producer; these pin the
// decision logic itself, including branches that are awkward to provoke
// against a live store (replica lag, malformed owner ids, lookup errors).

const CONFIG = {
    static_hosting_domain: 'site.puter.localhost',
    static_hosting_domain_alt: 'puter.site',
    private_app_hosting_domain: 'private.puter.localhost',
};

type Lookup = (
    subdomain: string,
    opts?: { primary?: boolean; cachedMisses?: Set<string> },
) => Promise<Record<string, unknown> | null>;

/** A store whose batched lookup answers each name through `lookup`. */
const batchStore = (lookup: Lookup, extra: Record<string, unknown> = {}) =>
    ({
        getBySubdomains: async (
            names: string[],
            opts?: { primary?: boolean; cachedMisses?: Set<string> },
        ) => {
            const rows = new Map<string, Record<string, unknown>>();
            for (const name of names) {
                const row = await lookup(name, opts);
                if (row) rows.set(name, row);
            }
            return rows;
        },
        ...extra,
    }) as never;

const fakeStore = (impl: Lookup) => batchStore(vi.fn(impl));

/** One app through the batched check. */
const backingIsUnavailable = async (
    args: Omit<
        Parameters<typeof hostedIndexUrlBackingsAreUnavailable>[0],
        'apps'
    > & {
        app: Parameters<
            typeof hostedIndexUrlBackingsAreUnavailable
        >[0]['apps'][number];
    },
) =>
    (
        await hostedIndexUrlBackingsAreUnavailable({
            apps: [args.app],
            subdomainStore: args.subdomainStore,
            config: args.config,
        })
    )[0];

describe('buildHostedSubdomainIndexUrlCandidates', () => {
    it('covers every hosting domain, protocol and path variant', () => {
        const candidates = buildHostedSubdomainIndexUrlCandidates('myapp', {
            static_hosting_domain: 'puter.site',
            protocol: 'https:',
        });
        expect(candidates).toEqual(
            expect.arrayContaining([
                'https://myapp.puter.site',
                'https://myapp.puter.site/',
                'https://myapp.puter.site/index.html',
                'http://myapp.puter.site',
                'http://myapp.puter.site/',
                'http://myapp.puter.site/index.html',
            ]),
        );
        // Nothing beyond the three path shapes the app write path accepts.
        expect(candidates).toHaveLength(6);
    });

    it('keeps both the ported and bare host for dev configs', () => {
        const candidates = buildHostedSubdomainIndexUrlCandidates('dev', {
            static_hosting_domain: 'site.puter.localhost:4100',
            protocol: 'http',
        });
        expect(candidates).toContain('http://dev.site.puter.localhost:4100/');
        expect(candidates).toContain('http://dev.site.puter.localhost/');
    });

    it('spans the alt and private hosting domains', () => {
        const candidates = buildHostedSubdomainIndexUrlCandidates('x', CONFIG);
        expect(candidates).toContain('https://x.puter.site/');
        expect(candidates).toContain('https://x.site.puter.localhost/');
        expect(candidates).toContain('https://x.private.puter.localhost/');
    });

    it('normalizes the name and refuses unusable input', () => {
        expect(
            buildHostedSubdomainIndexUrlCandidates('  MyApp  ', {
                static_hosting_domain: 'puter.site',
            }),
        ).toContain('https://myapp.puter.site/');
        expect(buildHostedSubdomainIndexUrlCandidates('', CONFIG)).toEqual([]);
        expect(buildHostedSubdomainIndexUrlCandidates(null, CONFIG)).toEqual(
            [],
        );
        expect(buildHostedSubdomainIndexUrlCandidates(42, CONFIG)).toEqual([]);
        // No hosting domain configured — nothing can be hosted, so nothing
        // is reserved.
        expect(buildHostedSubdomainIndexUrlCandidates('x', {})).toEqual([]);
    });
});

describe('extractPuterHostedSubdomain', () => {
    it('extracts the label from a hosted url', () => {
        expect(
            extractPuterHostedSubdomain('https://myapp.puter.site/', CONFIG),
        ).toBe('myapp');
    });

    it('matches the alt and private hosting domains too', () => {
        expect(
            extractPuterHostedSubdomain(
                'https://a.site.puter.localhost/index.html',
                CONFIG,
            ),
        ).toBe('a');
        expect(
            extractPuterHostedSubdomain(
                'https://b.private.puter.localhost/',
                CONFIG,
            ),
        ).toBe('b');
    });

    it('lowercases the hostname and ignores port and path', () => {
        expect(
            extractPuterHostedSubdomain(
                'https://MyApp.Puter.Site:8080/a/b?c=d#e',
                CONFIG,
            ),
        ).toBe('myapp');
    });

    it('reads a host with a trailing dot as the same host', () => {
        expect(
            extractPuterHostedSubdomain('https://myapp.puter.site./', CONFIG),
        ).toBe('myapp');
        expect(
            extractPuterHostedSubdomain(
                'https://a.site.puter.localhost..:8080/x',
                CONFIG,
            ),
        ).toBe('a');
        expect(
            extractPuterHostedSubdomain('https://puter.site./', CONFIG),
        ).toBeNull();
    });

    it('prefers the longest matching hosting domain', () => {
        // `x.site.puter.localhost` ends with both `site.puter.localhost`
        // and (hypothetically) a shorter configured suffix. Longest wins,
        // so the label is `x` — not `x.site`.
        expect(
            extractPuterHostedSubdomain('https://x.site.puter.localhost/', {
                ...CONFIG,
                private_app_hosting_domain_alt: 'puter.localhost',
            }),
        ).toBe('x');
    });

    it('returns null for non-hosted, bare, and malformed urls', () => {
        expect(
            extractPuterHostedSubdomain('https://example.com/', CONFIG),
        ).toBeNull();
        // The apex domain itself has no subdomain label.
        expect(
            extractPuterHostedSubdomain('https://puter.site/', CONFIG),
        ).toBeNull();
        expect(extractPuterHostedSubdomain('not a url', CONFIG)).toBeNull();
        expect(extractPuterHostedSubdomain('', CONFIG)).toBeNull();
        expect(extractPuterHostedSubdomain(null, CONFIG)).toBeNull();
        expect(extractPuterHostedSubdomain(undefined, CONFIG)).toBeNull();
        expect(extractPuterHostedSubdomain(123, CONFIG)).toBeNull();
    });

    it('returns null when no hosting domains are configured', () => {
        expect(
            extractPuterHostedSubdomain('https://myapp.puter.site/', {}),
        ).toBeNull();
    });
});

describe('hostedIndexUrlBackingsAreUnavailable (one app)', () => {
    it('is false for a non-hosted index_url without touching the store', async () => {
        const lookup = vi.fn(async () => null);
        expect(
            await backingIsUnavailable({
                app: {
                    index_url: 'https://example.com/',
                    owner_user_id: 1,
                },
                subdomainStore: batchStore(lookup),
                config: CONFIG,
            }),
        ).toBe(false);
        expect(lookup).not.toHaveBeenCalled();
    });

    it('is false when the subdomain is still owned by the app owner', async () => {
        expect(
            await backingIsUnavailable({
                app: {
                    index_url: 'https://mine.puter.site/',
                    owner_user_id: 7,
                },
                subdomainStore: fakeStore(async () => ({ user_id: 7 })),
                config: CONFIG,
            }),
        ).toBe(false);
    });

    it('is true when the subdomain no longer exists', async () => {
        expect(
            await backingIsUnavailable({
                app: {
                    index_url: 'https://gone.puter.site/',
                    owner_user_id: 7,
                },
                subdomainStore: fakeStore(async () => null),
                config: CONFIG,
            }),
        ).toBe(true);
    });

    it('is true when the subdomain was reclaimed by another user', async () => {
        expect(
            await backingIsUnavailable({
                app: {
                    index_url: 'https://taken.puter.site/',
                    owner_user_id: 7,
                },
                subdomainStore: fakeStore(async () => ({ user_id: 99 })),
                config: CONFIG,
            }),
        ).toBe(true);
    });

    it('re-checks the primary before declaring a replica miss dangling', async () => {
        // Mirrors the create/update ownership check: a freshly-created
        // subdomain may not have reached the replica yet, so a miss must
        // be confirmed against the primary rather than treated as gone.
        const getBySubdomain = vi.fn(
            async (_sub: string, opts?: { primary?: boolean }) =>
                opts?.primary ? { user_id: 7 } : null,
        );
        expect(
            await backingIsUnavailable({
                app: {
                    index_url: 'https://fresh.puter.site/',
                    owner_user_id: 7,
                },
                subdomainStore: batchStore(getBySubdomain),
                config: CONFIG,
            }),
        ).toBe(false);
        expect(getBySubdomain).toHaveBeenCalledTimes(2);
        expect(getBySubdomain).toHaveBeenLastCalledWith('fresh', {
            primary: true,
        });
    });

    it('trusts a negative-cache hit without asking the primary', async () => {
        const getBySubdomain = vi.fn(
            async (sub: string, opts?: { cachedMisses?: Set<string> }) => {
                opts?.cachedMisses?.add(sub);
                return null;
            },
        );
        expect(
            await backingIsUnavailable({
                app: {
                    index_url: 'https://gone.puter.site/',
                    owner_user_id: 7,
                },
                subdomainStore: batchStore(getBySubdomain),
                config: CONFIG,
            }),
        ).toBe(true);
        expect(getBySubdomain).toHaveBeenCalledTimes(1);
    });

    it('is true when the site root is in Trash, and false once it is not', async () => {
        const trashed = new Set([5]);
        const subdomainStore = batchStore(
            async () => ({ user_id: 7, root_dir_id: 5 }),
            { trashedRootDirIds: vi.fn(async () => trashed) },
        );
        const app = { index_url: 'https://mine.puter.site/', owner_user_id: 7 };
        expect(
            await backingIsUnavailable({
                app,
                subdomainStore,
                config: CONFIG,
            }),
        ).toBe(true);
        trashed.clear();
        expect(
            await backingIsUnavailable({
                app,
                subdomainStore,
                config: CONFIG,
            }),
        ).toBe(false);
    });

    it('counts the site as served when the Trash lookup fails', async () => {
        expect(
            await backingIsUnavailable({
                app: {
                    index_url: 'https://mine.puter.site/',
                    owner_user_id: 7,
                },
                subdomainStore: batchStore(
                    async () => ({ user_id: 7, root_dir_id: 5 }),
                    {
                        trashedRootDirIds: async () => {
                            throw new Error('fs down');
                        },
                    },
                ),
                config: CONFIG,
            }),
        ).toBe(false);
    });

    it('is true when either owner id is not a usable integer', async () => {
        // `undefined` and non-numeric strings coerce to NaN, so neither
        // side can be compared — withhold rather than guess.
        expect(
            await backingIsUnavailable({
                app: { index_url: 'https://orphan.puter.site/' },
                subdomainStore: fakeStore(async () => ({ user_id: 7 })),
                config: CONFIG,
            }),
        ).toBe(true);

        expect(
            await backingIsUnavailable({
                app: {
                    index_url: 'https://orphan.puter.site/',
                    owner_user_id: 7,
                },
                subdomainStore: fakeStore(async () => ({ user_id: 'abc' })),
                config: CONFIG,
            }),
        ).toBe(true);
    });

    it('is true for an ownerless app even though null coerces to 0', async () => {
        // Origin-bootstrapped apps carry `owner_user_id: null`. That is NOT
        // caught by the integer check — `Number(null)` is 0, a valid
        // integer — it falls through to the id comparison, where 0 can
        // never equal a real subdomain owner id. Pinned because the
        // outcome is right for a non-obvious reason: if the comparison
        // were ever loosened, this case would silently start passing.
        expect(
            await backingIsUnavailable({
                app: {
                    index_url: 'https://orphan.puter.site/',
                    owner_user_id: null,
                },
                subdomainStore: fakeStore(async () => ({ user_id: 7 })),
                config: CONFIG,
            }),
        ).toBe(true);
    });

    it('compares owner ids across string/number representations', async () => {
        // MySQL and sqlite disagree on whether ids come back as strings;
        // the guard must not read that as a reclaim.
        expect(
            await backingIsUnavailable({
                app: {
                    index_url: 'https://mine.puter.site/',
                    owner_user_id: '7',
                },
                subdomainStore: fakeStore(async () => ({ user_id: 7 })),
                config: CONFIG,
            }),
        ).toBe(false);
    });

    it('propagates store errors so callers decide the fail-closed policy', async () => {
        await expect(
            backingIsUnavailable({
                app: {
                    index_url: 'https://boom.puter.site/',
                    owner_user_id: 7,
                },
                subdomainStore: fakeStore(async () => {
                    throw new Error('db down');
                }),
                config: CONFIG,
            }),
        ).rejects.toThrow('db down');
    });
});

describe('buildHostedBackingDenial', () => {
    it('denies launch without redirecting to app-center', () => {
        // Empty `fallbackAppName` matters: this isn't an entitlement
        // problem, so the launcher must not bounce the user to a purchase
        // flow for an app whose backing is simply gone.
        expect(buildHostedBackingDenial()).toEqual({
            hasAccess: false,
            fallbackAppName: '',
            reason: 'hosted_backing_unavailable',
            checkedBy: 'core/hosted-subdomain-guard',
        });
    });
});

// Matches the hosting domains in config.default.json, so subdomain rows
// created through the real store resolve the same way `AppDriver` would see
// them in production.
const HOSTING_CONFIG = {
    static_hosting_domain: 'site.puter.localhost',
    static_hosting_domain_alt: 'host.puter.localhost',
    private_app_hosting_domain: 'app.puter.localhost',
    private_app_hosting_domain_alt: 'dev.puter.localhost',
};
const hostedUrl = (sub: string) => `https://${sub}.site.puter.localhost/`;

describe('hostedIndexUrlBackingsAreUnavailable (batched, against a real store)', () => {
    let server: PuterServer;

    beforeAll(async () => {
        server = await setupTestServer();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const makeUser = async () => {
        const username = `hab-${Math.random().toString(36).slice(2, 10)}`;
        return server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: false,
        });
    };

    it('resolves a mix of apps in input order with one batched call', async () => {
        const owner = await makeUser();
        const attacker = await makeUser();

        const liveSub = `live-${Math.random().toString(36).slice(2, 8)}`;
        await server.stores.subdomain.create({
            userId: owner.id,
            subdomain: liveSub,
        });
        const reclaimedSub = `reclaimed-${Math.random().toString(36).slice(2, 8)}`;
        await server.stores.subdomain.create({
            userId: attacker.id,
            subdomain: reclaimedSub,
        });
        const danglingSub = `dangling-${Math.random().toString(36).slice(2, 8)}`;

        const external = {
            index_url: 'https://elsewhere.example.com/',
            owner_user_id: owner.id,
        };
        const live = { index_url: hostedUrl(liveSub), owner_user_id: owner.id };
        const reclaimed = {
            index_url: hostedUrl(reclaimedSub),
            owner_user_id: owner.id,
        };
        const dangling = {
            index_url: hostedUrl(danglingSub),
            owner_user_id: owner.id,
        };

        const getBySubdomains = vi.spyOn(
            server.stores.subdomain,
            'getBySubdomains',
        );
        try {
            const results = await hostedIndexUrlBackingsAreUnavailable({
                apps: [external, live, reclaimed, dangling],
                subdomainStore: server.stores.subdomain,
                config: HOSTING_CONFIG,
            });
            // Input order preserved; external → false, live → false, a
            // reclaimed owner → true, a gone subdomain → true.
            expect(results).toEqual([false, false, true, true]);

            // One non-primary batch carrying only the three hosted names —
            // the external app never touches the store.
            expect(getBySubdomains).toHaveBeenCalledTimes(2);
            expect([...getBySubdomains.mock.calls[0]![0]].sort()).toEqual(
                [liveSub, reclaimedSub, danglingSub].sort(),
            );
            // Primary follow-up only for the one name still missing.
            expect(getBySubdomains.mock.calls[1]).toEqual([
                [danglingSub],
                { primary: true },
            ]);
        } finally {
            getBySubdomains.mockRestore();
        }
    });

    it('makes no store call when every app is non-hosted', async () => {
        const owner = await makeUser();
        const external = {
            index_url: 'https://elsewhere.example.com/',
            owner_user_id: owner.id,
        };
        const builtin = { index_url: undefined, owner_user_id: owner.id };

        const getBySubdomains = vi.spyOn(
            server.stores.subdomain,
            'getBySubdomains',
        );
        try {
            const results = await hostedIndexUrlBackingsAreUnavailable({
                apps: [external, builtin],
                subdomainStore: server.stores.subdomain,
                config: HOSTING_CONFIG,
            });
            expect(results).toEqual([false, false]);
            expect(getBySubdomains).not.toHaveBeenCalled();
        } finally {
            getBySubdomains.mockRestore();
        }
    });

    it('does exactly one primary batch covering every still-missing name', async () => {
        const owner = await makeUser();
        const goneA = `gone-a-${Math.random().toString(36).slice(2, 6)}`;
        const goneB = `gone-b-${Math.random().toString(36).slice(2, 6)}`;
        const danglingA = {
            index_url: hostedUrl(goneA),
            owner_user_id: owner.id,
        };
        const danglingB = {
            index_url: hostedUrl(goneB),
            owner_user_id: owner.id,
        };

        const getBySubdomains = vi.spyOn(
            server.stores.subdomain,
            'getBySubdomains',
        );
        try {
            const results = await hostedIndexUrlBackingsAreUnavailable({
                apps: [danglingA, danglingB],
                subdomainStore: server.stores.subdomain,
                config: HOSTING_CONFIG,
            });
            expect(results).toEqual([true, true]);
            expect(getBySubdomains).toHaveBeenCalledTimes(2);
            expect(getBySubdomains.mock.calls[1]![1]).toEqual({
                primary: true,
            });
            expect([...getBySubdomains.mock.calls[1]![0]].sort()).toEqual(
                [goneA, goneB].sort(),
            );
        } finally {
            getBySubdomains.mockRestore();
        }
    });

    it('skips the primary for a name already negative-cached', async () => {
        const owner = await makeUser();
        const dangling = {
            index_url: hostedUrl(
                `gone-c-${Math.random().toString(36).slice(2, 6)}`,
            ),
            owner_user_id: owner.id,
        };
        // The first call reads the primary and caches the miss.
        expect(
            await hostedIndexUrlBackingsAreUnavailable({
                apps: [dangling],
                subdomainStore: server.stores.subdomain,
                config: HOSTING_CONFIG,
            }),
        ).toEqual([true]);

        const getBySubdomains = vi.spyOn(
            server.stores.subdomain,
            'getBySubdomains',
        );
        const pread = vi.spyOn(server.clients.db, 'pread');
        try {
            await vi.waitFor(async () =>
                expect(
                    await hostedIndexUrlBackingsAreUnavailable({
                        apps: [dangling],
                        subdomainStore: server.stores.subdomain,
                        config: HOSTING_CONFIG,
                    }),
                ).toEqual([true]),
            );
            getBySubdomains.mockClear();
            pread.mockClear();
            expect(
                await hostedIndexUrlBackingsAreUnavailable({
                    apps: [dangling],
                    subdomainStore: server.stores.subdomain,
                    config: HOSTING_CONFIG,
                }),
            ).toEqual([true]);
            expect(getBySubdomains).toHaveBeenCalledTimes(1);
            expect(
                pread.mock.calls.filter(([sql]) =>
                    String(sql).includes('FROM `subdomains`'),
                ),
            ).toEqual([]);
        } finally {
            getBySubdomains.mockRestore();
            pread.mockRestore();
        }
    });

    it('reports a site rooted in Trash as unavailable', async () => {
        const owner = await makeUser();
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            owner,
        );
        const trash = await server.stores.fsEntry.getEntryByPath(
            `/${owner.username}/Trash`,
        );
        const publicDir = await server.stores.fsEntry.getEntryByPath(
            `/${owner.username}/Public`,
        );
        const trashedSub = `trashed-${Math.random().toString(36).slice(2, 8)}`;
        const liveSub = `served-${Math.random().toString(36).slice(2, 8)}`;
        await server.stores.subdomain.create({
            userId: owner.id,
            subdomain: trashedSub,
            rootDirId: trash!.id,
        });
        await server.stores.subdomain.create({
            userId: owner.id,
            subdomain: liveSub,
            rootDirId: publicDir!.id,
        });

        expect(
            await hostedIndexUrlBackingsAreUnavailable({
                apps: [
                    {
                        index_url: hostedUrl(trashedSub),
                        owner_user_id: owner.id,
                    },
                    { index_url: hostedUrl(liveSub), owner_user_id: owner.id },
                ],
                subdomainStore: server.stores.subdomain,
                config: HOSTING_CONFIG,
            }),
        ).toEqual([true, false]);
    });
});

describe('resolveCustomHostSubdomain', () => {
    const ON = { custom_domains_enabled: true };
    const events = (
        listener?: (data: {
            host: string;
            result: { subdomain: string | null };
        }) => void,
    ) => {
        const emitAndWait = vi.fn(
            async (
                _key: string,
                data: { host: string; result: { subdomain: string | null } },
                meta: { listener_failed?: boolean },
            ) => {
                try {
                    listener?.(data);
                } catch {
                    meta.listener_failed = true;
                }
            },
        );
        return {
            emitAndWait,
            hasListeners: () => !!listener,
        } as unknown as Parameters<typeof resolveCustomHostSubdomain>[2] & {
            emitAndWait: typeof emitAndWait;
        };
    };

    it('returns the claimed site for a normalized host', async () => {
        const ev = events((data) => {
            if (data.host === 'app.example.com') data.result.subdomain = 'foo';
        });
        await expect(
            resolveCustomHostSubdomain('App.Example.com.', ON, ev),
        ).resolves.toBe('foo');
    });

    it('never emits without a listener, with the flag off, or for non-domains', async () => {
        const none = events();
        await expect(
            resolveCustomHostSubdomain('app.example.com', ON, none),
        ).resolves.toBeNull();
        expect(none.emitAndWait).not.toHaveBeenCalled();

        const ev = events(() => {});
        for (const host of ['localhost', '10.0.0.1', '', null]) {
            await expect(
                resolveCustomHostSubdomain(host, ON, ev),
            ).resolves.toBeNull();
        }
        await expect(
            resolveCustomHostSubdomain('app.example.com', {}, ev),
        ).resolves.toBeNull();
        await expect(
            resolveCustomHostSubdomain('app.example.com', ON, null),
        ).resolves.toBeNull();
        expect(ev.emitAndWait).not.toHaveBeenCalled();
    });

    it('throws when a listener failed', async () => {
        const ev = events(() => {
            throw new Error('down');
        });
        await expect(
            resolveCustomHostSubdomain('app.example.com', ON, ev),
        ).rejects.toMatchObject({ statusCode: 503 });
    });
});
