import { suite } from '../harness/types.ts';
import type {
    SuiteTestSpec,
    TestContext,
} from '../harness/types.ts';

/**
 * Teams registers its own routes, so every test here needs a build that has
 * it. Applied to the whole suite rather than each test: without the
 * capability the runners report them skipped, not failed.
 */
const CLIENT_SIDE = new Set([
    'create with a blank name rejects before reaching the server',
]);

const needsTeams = (
    tests: Record<string, SuiteTestSpec>,
): Record<string, SuiteTestSpec> =>
    Object.fromEntries(
        Object.entries(tests).map(([name, spec]) => [
            name,
            CLIENT_SIDE.has(name)
                ? spec
                : typeof spec === 'function'
                    ? { requires: ['teams'], fn: spec }
                    : { ...spec, requires: ['teams', ...(spec.requires ?? [])] },
        ]),
    );

/**
 * Handles and usernames are unique across the whole deployment, and the suites
 * share one server, so every fixture carries a random tag.
 */
const tag = () => Math.random().toString(36).slice(2, 8);

type Team = { uid: string; name: string | null; handle: string | null; isOwner: boolean; role: string };

const makeTeam = async (t: TestContext, label: string): Promise<Team> =>
    (await t.puter.teams.create({ name: `Teams Suite ${label}`, handle: `ts-${label}-${tag()}` })) as Team;

/**
 * Run as the second user, whose mutation budget the other tests leave alone.
 * `runAsApp` runs its argument as an app of theirs.
 */
const asOther = async (
    t: TestContext,
    run: (runAsApp: (inApp: () => Promise<void>) => Promise<void>) => Promise<void>,
): Promise<void> => {
    const session = t.env.users.other.token;
    // setAuthToken keeps an app's identity, so it is put back afterwards.
    const sdk = t.puter as unknown as { appID?: string; appDataPath?: string };
    const { appID, appDataPath } = sdk;
    const restore = (token: string) => {
        t.puter.setAuthToken(token);
        sdk.appID = appID;
        sdk.appDataPath = appDataPath;
    };
    restore(session);
    try {
        await run(async (inApp) => {
            const name = `teams-suite-${tag()}${tag()}`;
            const app = (await t.puter.apps.create(name, `https://example.com/${name}`)) as { uid: string };
            const response = await fetch(`${t.env.apiOrigin}/auth/get-user-app-token`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` },
                body: JSON.stringify({ app_uid: app.uid }),
            });
            t.puter.setAuthToken(((await response.json()) as { token: string }).token);
            await inApp();
            restore(session);
        });
    } finally {
        restore(t.env.users.user.token);
    }
};

const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
    try {
        await run();
        return undefined;
    } catch (e) {
        return (e as { code?: string }).code;
    }
};

export default suite('teams', needsTeams({
    'create returns the team with the caller as owner': async (t) => {
        const team = await makeTeam(t, 'create');
        t.assert.ok(typeof team.uid === 'string' && team.uid.length > 0, 'uid should be set');
        t.assert.equal(team.name, 'Teams Suite create');
        t.assert.equal(team.isOwner, true);
        t.assert.equal(team.role, 'owner');
    },

    'create without a handle leaves it null': async (t) => {
        const team = (await t.puter.teams.create({ name: `Teams Suite nohandle ${tag()}` })) as Team;
        t.assert.equal(team.handle, null);
    },

    'create with a blank name rejects before reaching the server': async (t) => {
        await t.assert.rejects(
            () => t.puter.teams.create({ name: '   ' }),
            'a blank name should reject',
        );
    },

    'get returns a team the caller belongs to': async (t) => {
        const team = await makeTeam(t, 'get');
        const fetched = (await t.puter.teams.get(team.uid)) as Team;
        t.assert.equal(fetched.uid, team.uid);
        t.assert.equal(fetched.handle, team.handle);
    },

    'get on an unknown uid rejects': async (t) => {
        await t.assert.rejects(
            () => t.puter.teams.get(`t-missing-${tag()}`),
            'an unknown team should reject',
        );
    },

    'list returns an array by default and the envelope with a cursor': async (t) => {
        const team = await makeTeam(t, 'list');

        const all = (await t.puter.teams.list()) as Team[];
        t.assert.ok(Array.isArray(all), 'list with no options should return an array');
        t.assert.ok(all.some((x) => x.uid === team.uid), 'created team should appear in list');

        const page = (await t.puter.teams.list({ cursor: null })) as { items: Team[] };
        t.assert.ok(Array.isArray(page.items), 'list with a cursor should return the page envelope');
        t.assert.ok(page.items.some((x) => x.uid === team.uid), 'envelope should carry the team');
    },

    'list streams page envelopes': async (t) => {
        const team = await makeTeam(t, 'stream');
        const seen: string[] = [];
        for await (const page of t.puter.teams.list({ stream: true }) as AsyncIterableIterator<{ items: Team[] }>) {
            for (const x of page.items) seen.push(x.uid);
        }
        t.assert.ok(seen.includes(team.uid), 'streamed pages should carry the team');
    },

    'update renames a team and releases its handle': async (t) => {
        const team = await makeTeam(t, 'update');
        const renamed = (await t.puter.teams.update(team.uid, { name: 'Teams Suite renamed' })) as Team;
        t.assert.equal(renamed.name, 'Teams Suite renamed');
        t.assert.equal(renamed.handle, team.handle);

        const released = (await t.puter.teams.update(team.uid, { handle: null })) as Team;
        t.assert.equal(released.handle, null);
    },

    'delete removes the team from list': async (t) => {
        const team = await makeTeam(t, 'delete');
        await t.puter.teams.delete(team.uid);
        const all = (await t.puter.teams.list()) as Team[];
        t.assert.ok(!all.some((x) => x.uid === team.uid), 'deleted team should be gone from list');
    },

    'listMembers includes the owner account': async (t) => {
        const team = await makeTeam(t, 'members');
        const members = (await t.puter.teams.listMembers(team.uid)) as Array<{ username: string }>;
        t.assert.ok(Array.isArray(members), 'listMembers with no options should return an array');
        t.assert.ok(
            members.some((m) => m.username === t.env.users.user.username),
            'the owner should be a member of their own team',
        );
    },

    'listMembers rejects offset, which the keyset route would ignore': async (t) => {
        const team = await makeTeam(t, 'offset');
        await t.assert.rejects(
            async () => t.puter.teams.listMembers(team.uid, { offset: 1 } as never),
            'offset should be refused',
        );
    },

    'createMember provisions an account that then appears as a member': async (t) => {
        const team = await makeTeam(t, 'provision');
        const username = `tsm${tag()}`;
        const created = (await t.puter.teams.createMember(team.uid, {
            username,
            email: `${username}@example.com`,
        })) as { username: string; temporaryPassword: string };

        t.assert.equal(created.username, username);
        t.assert.ok(
            typeof created.temporaryPassword === 'string' && created.temporaryPassword.length > 0,
            'a one-time credential should come back',
        );

        const members = (await t.puter.teams.listMembers(team.uid)) as Array<{ username: string; orgOwned: boolean }>;
        const member = members.find((m) => m.username === username);
        t.assert.ok(!!member, 'the provisioned account should be a member');
        t.assert.equal(member!.orgOwned, true);
    },

    'createMember needs no email, and the owner sees each seat uuid': async (t) => {
        const team = await makeTeam(t, 'no-email');
        const username = `tsn${tag()}`;
        const created = (await t.puter.teams.createMember(team.uid, {
            username,
        })) as { username: string; temporaryPassword: string };
        t.assert.equal(created.username, username);
        t.assert.ok(created.temporaryPassword.length > 0, 'credential still issued');

        const members = (await t.puter.teams.listMembers(team.uid)) as Array<{
            username: string; orgOwned: boolean; uuid?: string;
        }>;
        const member = members.find((m) => m.username === username);
        t.assert.ok(!!member, 'the emailless seat should be a member');
        // The uuid is what billing keys a seat's plan on; owner-only.
        t.assert.ok(
            typeof member!.uuid === 'string' && member!.uuid.length > 0,
            'the owner should see the seat uuid',
        );
    },

    'listMembers tells the owner which seats still have a password to set': async (t) => {
        const team = await makeTeam(t, 'pending');
        const username = `tsp${tag()}`;
        await t.puter.teams.createMember(team.uid, { username });

        const members = (await t.puter.teams.listMembers(team.uid)) as Array<{
            username: string; passwordPending?: boolean;
        }>;
        const seat = members.find((m) => m.username === username);
        const owner = members.find((m) => m.username === t.env.users.user.username);
        t.assert.equal(seat?.passwordPending, true);
        t.assert.equal(owner?.passwordPending, false);
    },

    "a member's listMembers carries no passwordPending": {
        // Sends the seat's session cookie by hand, which a browser page cannot.
        platforms: ['node', 'workerd'],
        fn: async (t) => {
            const team = await makeTeam(t, 'member-view');
            const username = `tsv${tag()}`;
            const { temporaryPassword } = (await t.puter.teams.createMember(team.uid, {
                username,
            })) as { temporaryPassword: string };

            const login = await fetch(`${t.env.origin}/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Origin: t.env.origin },
                body: JSON.stringify({ username, password: temporaryPassword }),
            });
            t.assert.ok(login.ok, `seat login failed: ${login.status}`);
            // The body carries a GUI token; the change-password gate wants the session cookie's.
            const setCookies = login.headers.getSetCookie?.() ?? [login.headers.get('set-cookie') ?? ''];
            const cookie = setCookies.find((c) => /httponly/iu.test(c))?.split(';')[0] ?? '';
            const token = cookie.slice(cookie.indexOf('=') + 1);
            t.assert.ok(cookie.includes('=') && token.length > 0, 'login should set a session cookie');

            const changed = await fetch(`${t.env.origin}/user-protected/change-password`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Origin: t.env.origin,
                    Authorization: `Bearer ${token}`,
                    Cookie: cookie,
                },
                body: JSON.stringify({ password: temporaryPassword, new_pass: `seat-${tag()}-${tag()}` }),
            });
            t.assert.ok(changed.ok, `password change failed: ${changed.status}`);

            t.puter.setAuthToken(token);
            try {
                const members = (await t.puter.teams.listMembers(team.uid)) as Array<Record<string, unknown>>;
                t.assert.ok(members.length > 0, 'the member should see the roster');
                for (const m of members) {
                    // orgOwned shows the account view was served, not the username-only app view.
                    t.assert.equal(typeof m.orgOwned, 'boolean');
                    t.assert.ok(!('uuid' in m), `${String(m.username)} should carry no uuid`);
                    t.assert.ok(!('passwordPending' in m), `${String(m.username)} should carry no passwordPending`);
                }
            } finally {
                t.puter.setAuthToken(t.env.users.user.token);
            }
        },
    },

    'createMember with a taken username rejects': async (t) => {
        const team = await makeTeam(t, 'taken');
        await t.assert.rejects(
            () =>
                t.puter.teams.createMember(team.uid, {
                    username: t.env.users.other.username,
                    email: `taken-${tag()}@example.com`,
                }),
            'a username already in use should reject',
        );
    },

    'resendActivation issues a different credential before first sign-in': async (t) => {
        const team = await makeTeam(t, 'reissue');
        const username = `tsr${tag()}`;
        const first = (await t.puter.teams.createMember(team.uid, {
            username,
            email: `${username}@example.com`,
        })) as { temporaryPassword: string };

        const again = (await t.puter.teams.resendActivation(team.uid, username)) as {
            username: string;
            temporaryPassword: string;
        };
        t.assert.equal(again.username, username);
        t.assert.ok(again.temporaryPassword !== first.temporaryPassword, 'the credential should be replaced');
    },

    'disable then enable a provisioned account': async (t) => {
        const team = await makeTeam(t, 'disable');
        const username = `tsd${tag()}`;
        await t.puter.teams.createMember(team.uid, { username, email: `${username}@example.com` });

        await t.puter.teams.disableMember(team.uid, username);
        await t.puter.teams.enableMember(team.uid, username);
    },

    'the owner gives and takes the admin role': async (t) => {
        const team = await makeTeam(t, 'role');
        const username = `tsr${tag()}`;
        await t.puter.teams.createMember(team.uid, { username });
        const roleOf = async () => {
            const members = (await t.puter.teams.listMembers(team.uid)) as Array<{ username: string; role: string }>;
            return members.find((m) => m.username === username)?.role;
        };

        t.assert.equal(await roleOf(), 'member');
        await t.puter.teams.setMemberRole(team.uid, username, 'admin');
        t.assert.equal(await roleOf(), 'admin');
        await t.puter.teams.setMemberRole(team.uid, username, null);
        t.assert.equal(await roleOf(), 'member');
    },

    'deleting a member is refused until it is disabled': async (t) => {
        const team = await makeTeam(t, 'harddelete');
        const username = `tsx${tag()}`;
        await t.puter.teams.createMember(team.uid, { username, email: `${username}@example.com` });

        await t.assert.rejects(
            () => t.puter.teams.deleteMemberAccount(team.uid, username),
            'a live account should not be deletable',
        );

        await t.puter.teams.disableMember(team.uid, username);
        await t.puter.teams.deleteMemberAccount(team.uid, username);

        const members = (await t.puter.teams.listMembers(team.uid)) as Array<{ username: string }>;
        t.assert.ok(
            !members.some((m) => m.username === username),
            'the deleted account should be gone from the member list',
        );
    },

    'disabling an account that is not a member rejects': async (t) => {
        const team = await makeTeam(t, 'notamember');
        await t.assert.rejects(
            () => t.puter.teams.disableMember(team.uid, t.env.users.other.username),
            'an account outside the team should reject',
        );
    },

    'the audit log records what the team did': async (t) => {
        const team = await makeTeam(t, 'audit');
        const username = `tsa${tag()}`;
        await t.puter.teams.createMember(team.uid, { username, email: `${username}@example.com` });
        await t.puter.teams.disableMember(team.uid, username);

        const entries = (await t.puter.teams.listAudit(team.uid)) as Array<{
            action: string;
            username: string | null;
            actorUsername: string | null;
        }>;
        t.assert.ok(Array.isArray(entries), 'listAudit with no options should return an array');
        const disabled = entries.find((e) => e.action === 'disable' && e.username === username);
        t.assert.ok(!!disabled, 'disabling should be recorded');
        t.assert.equal(disabled!.actorUsername, t.env.users.user.username);
    },

    'listOwnAudit is scoped to the caller': async (t) => {
        const team = await makeTeam(t, 'ownaudit');
        const username = `tso${tag()}`;
        await t.puter.teams.createMember(team.uid, { username, email: `${username}@example.com` });

        const mine = (await t.puter.teams.listOwnAudit(team.uid)) as Array<{ username: string | null }>;
        t.assert.ok(
            mine.every((e) => e.username !== username),
            "another account's entries should not be in the caller's own audit",
        );
    },

    'policies are set, resolved for a member, listed and cleared': async (t) => {
        const team = await makeTeam(t, 'policies');
        const username = `tsq${tag()}`;
        await t.puter.teams.createMember(team.uid, { username });
        const members = (await t.puter.teams.listMembers(team.uid)) as Array<{ username: string; uuid: string }>;
        const { uuid } = members.find((m) => m.username === username)!;

        await t.puter.teams.setPolicy(team.uid, 'team', { ai: false, sharing: 'team' });
        await t.puter.teams.setPolicy(team.uid, { userUuid: uuid }, { ai: true });

        const resolved = (await t.puter.teams.getMemberPolicy(team.uid, uuid)) as {
            policy: Record<string, unknown>; sources: Record<string, string>;
        };
        t.assert.equal(resolved.policy.ai, true);
        t.assert.equal(resolved.sources.ai, 'user');
        t.assert.equal(resolved.policy.sharing, 'team');
        t.assert.equal(resolved.sources.email, 'default');

        await t.puter.teams.clearPolicy(team.uid, { userUuid: uuid });
        const layers = (await t.puter.teams.listPolicies(team.uid)) as Array<{ scope: string }>;
        t.assert.equal(layers.map((l) => l.scope).join(), 'team');
    },

    'a policy someone else changed since is not replaced or cleared': async (t) => {
        const team = await makeTeam(t, 'conflict');
        const { teams } = t.puter;
        const seen = (await teams.setPolicy(team.uid, 'team', { ai: false }, { ifUpdatedAt: null })) as { updatedAt: number };
        await teams.setPolicy(team.uid, 'team', { email: false }, { ifUpdatedAt: seen.updatedAt });
        for ( const change of [
            () => teams.setPolicy(team.uid, 'team', {}, { ifUpdatedAt: seen.updatedAt }),
            () => teams.clearPolicy(team.uid, 'team', { ifUpdatedAt: seen.updatedAt }),
        ] ) {
            let code;
            try {
                await change();
            } catch (e) {
                code = (e as { code?: string }).code;
            }
            t.assert.equal(code, 'team_policy_conflict');
        }
        const [layer] = (await teams.listPolicies(team.uid)) as Array<{ policy: object; updatedAt: number }>;
        t.assert.deepEqual(layer.policy, { email: false });
        await teams.clearPolicy(team.uid, 'team', { ifUpdatedAt: layer.updatedAt });
        t.assert.equal(((await teams.listPolicies(team.uid)) as unknown[]).length, 0);
    },

    'a subteam admin role is set and the subteam\'s candidates are listed': async (t) => {
        const team = await makeTeam(t, 'subadmin');
        const username = `tsa${tag()}`;
        await t.puter.teams.createMember(team.uid, { username });
        const members = (await t.puter.teams.listMembers(team.uid)) as Array<{ username: string; uuid: string }>;
        const { uuid } = members.find((m) => m.username === username)!;
        const subteam = (await t.puter.teams.createSubteam(team.uid, { name: 'Admins' })) as { uid: string };
        const candidate = async () =>
            ((await t.puter.teams.listSubteamCandidates(team.uid, subteam.uid, { search: username })) as Array<{
                uuid: string; inSubteam: boolean;
            }>).find((c) => c.uuid === uuid);

        t.assert.equal((await candidate())?.inSubteam, false);
        await t.puter.teams.addSubteamMember(team.uid, subteam.uid, uuid);
        t.assert.equal((await candidate())?.inSubteam, true);
        t.assert.deepEqual(
            await t.puter.teams.setSubteamMemberRole(team.uid, subteam.uid, uuid, 'admin'),
            { userUuid: uuid, role: 'admin' },
        );
        const row = ((await t.puter.teams.listSubteamMembers(team.uid, subteam.uid)) as Array<{ uuid: string; role?: string | null }>)
            .find((m) => m.uuid === uuid);
        t.assert.equal(row?.role, 'admin');
        await t.puter.teams.setSubteamMemberRole(team.uid, subteam.uid, uuid, null);
    },

    'a subteam role for an account outside the subteam rejects': async (t) => {
        const team = await makeTeam(t, 'subrole');
        const subteam = (await t.puter.teams.createSubteam(team.uid, { name: 'Empty' })) as { uid: string };
        await t.assert.rejects(
            () => t.puter.teams.setSubteamMemberRole(team.uid, subteam.uid, 'not-a-member', 'admin'),
            'an account outside the subteam should reject',
        );
    },

    'a policy with an unknown setting rejects': async (t) => {
        const team = await makeTeam(t, 'badpolicy');
        await t.assert.rejects(
            () => t.puter.teams.setPolicy(team.uid, 'team', { telepathy: false } as never),
            'an unknown setting should reject',
        );
    },

    'an app reads roles from the directory and keeps config for the team': async (t) =>
        asOther(t, async (runAsApp) => {
            const { teams } = t.puter;
            const team = await makeTeam(t, 'app');
            await teams.update(team.uid, { directoryEnabled: true });
            t.assert.equal(await codeOf(() => teams.getAppData(team.uid)), 'forbidden');
            t.assert.equal(await codeOf(() => teams.getAppConfig(team.uid)), 'forbidden');

            await runAsApp(async () => {
                const [entry] = await teams.listDirectory(team.uid);
                t.assert.equal(entry.username, t.env.users.other.username);
                t.assert.equal(entry.role, 'owner');
                t.assert.deepEqual(await teams.getDirectoryEntry(team.uid, entry.uuid), entry);
                t.assert.equal(
                    await codeOf(() => teams.getDirectoryEntry(team.uid, `missing-${tag()}`)),
                    'not_a_team_member',
                );

                t.assert.equal(await teams.getAppData(team.uid), null);
                await teams.setAppData(team.uid, { workspaceId: 'ws-1' });
                t.assert.deepEqual(await teams.getAppData(team.uid), { workspaceId: 'ws-1' });
                await teams.deleteAppData(team.uid);
                t.assert.equal(await teams.getAppData(team.uid), null);

                const none = { config: null, setByOwner: false };
                t.assert.deepEqual(await teams.getAppConfig(team.uid), none);
                const saved = { config: { workspaceId: 'ws-2' }, setByOwner: true };
                t.assert.deepEqual(await teams.setAppConfig(team.uid, { workspaceId: 'ws-2' }), saved);
                t.assert.deepEqual(await teams.getAppConfig(team.uid), saved);
                // One record under both names.
                t.assert.deepEqual(await teams.getAppData(team.uid), { workspaceId: 'ws-2' });
                t.assert.equal(await codeOf(() => teams.setAppConfig(team.uid, ['a'] as never)), 'invalid_request');
                await teams.deleteAppConfig(team.uid);
                t.assert.deepEqual(await teams.getAppConfig(team.uid), none);
            });
        }),

    'the owner lets apps manage the team, and an app not allowed to is still refused': async (t) =>
        asOther(t, async (runAsApp) => {
            const { teams } = t.puter;
            const team = await makeTeam(t, 'app-manage');
            t.assert.equal((await teams.get(team.uid)).appsManageEnabled, false);
            await runAsApp(async () => {
                t.assert.equal(await codeOf(() => teams.get(team.uid)), 'app_management_disabled');
            });
            const on = await teams.update(team.uid, { appsManageEnabled: true });
            t.assert.equal(on.appsManageEnabled, true);

            await runAsApp(async () => {
                // The owner hasn't granted this app the team; consent would allow reads.
                t.assert.equal(
                    await codeOf(() => teams.get(team.uid)),
                    'app_management_consent_required',
                );
                // Consent never covers disabling a member.
                t.assert.equal(
                    await codeOf(() => teams.disableMember(team.uid, t.env.users.other.username)),
                    'app_action_not_allowed',
                );
                t.assert.equal(
                    await codeOf(() => teams.update(team.uid, { appsManageEnabled: false })),
                    'forbidden',
                );
            });
            t.assert.equal((await teams.get(team.uid)).appsManageEnabled, true);
        }),

    'listDirectory with ifVersion answers unchanged at the current version': async (t) =>
        asOther(t, async () => {
            const { teams } = t.puter;
            const team = await makeTeam(t, 'version');
            // Switching the directory on is itself a change.
            await teams.update(team.uid, { directoryEnabled: true });
            const page = await teams.listDirectory(team.uid, { cursor: null });
            t.assert.ok(page.version > 0, 'the version should have grown');
            t.assert.deepEqual(
                await teams.listDirectory(team.uid, { ifVersion: page.version }),
                { unchanged: true, version: page.version },
            );

            const older = await teams.listDirectory(team.uid, { ifVersion: page.version - 1 });
            t.assert.ok(!('unchanged' in older), 'an older version should return a page');
            const { items, version } = older as { items: Array<{ role: string }>; version: number };
            t.assert.equal(version, page.version);
            t.assert.equal(items[0]?.role, 'owner');
        }),

    'another user cannot read a team they do not belong to': async (t) => {
        const team = await makeTeam(t, 'isolation');
        const resp = await fetch(`${t.env.apiOrigin}/teams/${team.uid}`, {
            headers: { Authorization: `Bearer ${t.env.users.other.token}` },
        });
        t.assert.ok(resp.status >= 400, `a non-member read should be refused, got ${resp.status}`);
    },
}));
