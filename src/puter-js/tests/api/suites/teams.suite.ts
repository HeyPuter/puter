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

type Team = { uid: string; name: string | null; handle: string | null; role: string; features: Record<string, string> };
type Member = { uuid: string; username: string; role: string; orgOwned: boolean; passwordPending: boolean };
type Page<T> = { items: T[]; cursor?: string };

const makeTeam = async (t: TestContext, label: string): Promise<Team> =>
    (await t.puter.teams.create({ name: `Teams Suite ${label}`, handle: `ts-${label}-${tag()}` })) as Team;

/**
 * Team changes are limited per user per minute, so tests that only read a team
 * or are refused share one, per server.
 */
const sharedTeams = new Map<string, Promise<Team>>();
const sharedTeam = (t: TestContext): Promise<Team> => {
    const key = t.env.apiOrigin;
    let team = sharedTeams.get(key);
    if (!team) {
        team = (async () => {
            try {
                return await makeTeam(t, 'shared');
            } catch (e) {
                sharedTeams.delete(key);
                throw e;
            }
        })();
        sharedTeams.set(key, team);
    }
    return team;
};

/**
 * Run as the second user. Team changes are limited per user per minute, so the
 * suite's changes are split between the two accounts.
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

/** A whole test run as the second user. */
const onOther = (fn: (t: TestContext) => Promise<void>) => (t: TestContext) => asOther(t, () => fn(t));

const membersOf = async (t: TestContext, uid: string): Promise<Member[]> =>
    ((await t.puter.teams.listMembers(uid, { limit: 200 })) as Page<Member>).items;

const uuidOf = async (t: TestContext, uid: string, username: string): Promise<string> =>
    (await membersOf(t, uid)).find((m) => m.username === username)!.uuid;

/** Activity is written in batches every few seconds, so reads of it poll. */
const eventually = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
    const deadline = Date.now() + 8_000;
    for (;;) {
        const value = await read();
        if (done(value) || Date.now() >= deadline) return value;
        await new Promise((resolve) => setTimeout(resolve, 500));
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
        t.assert.equal(team.role, 'owner');
        t.assert.ok(!('isOwner' in team), 'isOwner should be gone');
        t.assert.equal(typeof team.features, 'object');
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
        const team = await sharedTeam(t);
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

    'list returns a page': async (t) => {
        const team = await sharedTeam(t);
        const page = (await t.puter.teams.list({ limit: 200 })) as Page<Team>;
        t.assert.ok(Array.isArray(page.items), 'list should return the page envelope');
        t.assert.ok(page.items.some((x) => x.uid === team.uid), 'created team should appear in list');
    },

    'list streams page envelopes': async (t) => {
        const team = await sharedTeam(t);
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
        const all = ((await t.puter.teams.list({ limit: 200 })) as Page<Team>).items;
        t.assert.ok(!all.some((x) => x.uid === team.uid), 'deleted team should be gone from list');
    },

    'listMembers includes the owner account': async (t) => {
        const team = await sharedTeam(t);
        const members = await membersOf(t, team.uid);
        t.assert.ok(
            members.some((m) => m.username === t.env.users.user.username),
            'the owner should be a member of their own team',
        );
    },

    'listMembers rejects offset, which the keyset route would ignore': async (t) => {
        const team = await sharedTeam(t);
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

        const members = await membersOf(t, team.uid);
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

        const members = await membersOf(t, team.uid);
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

        const members = await membersOf(t, team.uid);
        const seat = members.find((m) => m.username === username);
        const owner = members.find((m) => m.username === t.env.users.user.username);
        t.assert.equal(seat?.passwordPending, true);
        t.assert.equal(owner?.passwordPending, false);
    },

    "a member can't list the team's accounts": {
        // Sends the seat's session cookie by hand, which a browser page cannot.
        platforms: ['node', 'workerd'],
        fn: async (t) => {
            const team = await makeTeam(t, 'member-view');
            await t.puter.teams.update(team.uid, { directoryEnabled: true });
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
                t.assert.equal(await codeOf(() => t.puter.teams.listMembers(team.uid)), 'not_a_team_admin');
                const directory = (await t.puter.teams.listDirectory(team.uid)) as Page<{ username: string }>;
                t.assert.ok(directory.items.length > 0, 'the member should see the directory');
            } finally {
                t.puter.setAuthToken(t.env.users.user.token);
            }
        },
    },

    'createMember with a taken username rejects': async (t) => {
        const team = await sharedTeam(t);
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
        })) as Member & { temporaryPassword: string };

        const again = (await t.puter.teams.resendActivation(team.uid, first.uuid)) as {
            temporaryPassword: string;
        };
        t.assert.ok(
            typeof again.temporaryPassword === 'string' && again.temporaryPassword.length > 0,
            'a new credential should come back',
        );
        t.assert.ok(again.temporaryPassword !== first.temporaryPassword, 'the credential should be replaced');
    },

    'disable then enable a provisioned account': async (t) => {
        const team = await makeTeam(t, 'disable');
        const username = `tsd${tag()}`;
        await t.puter.teams.createMember(team.uid, { username, email: `${username}@example.com` });

        const uuid = await uuidOf(t, team.uid, username);

        t.assert.equal(((await t.puter.teams.disableMember(team.uid, uuid)) as Member & { disabled: boolean }).disabled, true);
        t.assert.equal(((await t.puter.teams.enableMember(team.uid, uuid)) as Member & { disabled: boolean }).disabled, false);
    },

    'getMember returns one account by uuid': async (t) => {
        const team = await makeTeam(t, 'getmember');
        const username = `tsg${tag()}`;
        const created = (await t.puter.teams.createMember(team.uid, { username })) as Member;
        const fetched = (await t.puter.teams.getMember(team.uid, created.uuid)) as Member;
        t.assert.equal(fetched.username, username);
        t.assert.equal(fetched.role, 'member');
    },

    'the owner gives and takes the admin role': onOther(async (t) => {
        const team = await makeTeam(t, 'role');
        const username = `tsr${tag()}`;
        await t.puter.teams.createMember(team.uid, { username });
        const uuid = await uuidOf(t, team.uid, username);
        const roleOf = async () => ((await t.puter.teams.getMember(team.uid, uuid)) as Member).role;

        t.assert.equal(await roleOf(), 'member');
        t.assert.equal(((await t.puter.teams.setMemberRole(team.uid, uuid, 'admin')) as Member).role, 'admin');
        t.assert.equal(await roleOf(), 'admin');
        await t.puter.teams.setMemberRole(team.uid, uuid, 'member');
        t.assert.equal(await roleOf(), 'member');
    }),

    'deleting a member is refused until it is disabled': onOther(async (t) => {
        const team = await makeTeam(t, 'harddelete');
        const username = `tsx${tag()}`;
        await t.puter.teams.createMember(team.uid, { username, email: `${username}@example.com` });

        const uuid = await uuidOf(t, team.uid, username);
        t.assert.equal(
            await codeOf(() => t.puter.teams.deleteMemberAccount(team.uid, uuid)),
            'account_must_be_disabled_first',
        );

        await t.puter.teams.disableMember(team.uid, uuid);
        await t.puter.teams.deleteMemberAccount(team.uid, uuid);

        const members = await membersOf(t, team.uid);
        t.assert.ok(
            !members.some((m) => m.username === username),
            'the deleted account should be gone from the member list',
        );
    }),

    'disabling an account that is not a member rejects': async (t) => {
        const team = await sharedTeam(t);
        t.assert.equal(
            await codeOf(() => t.puter.teams.disableMember(team.uid, crypto.randomUUID())),
            'not_a_team_member',
        );
    },

    'the activity log records what the team did': async (t) => {
        const team = await makeTeam(t, 'activity');
        const username = `tsa${tag()}`;
        const created = (await t.puter.teams.createMember(team.uid, { username })) as Member;
        await t.puter.teams.disableMember(team.uid, created.uuid);

        type Entry = { username: string | null; targetUsername: string | null };
        const recorded = (e: Entry) => e.targetUsername === username && e.username === t.env.users.user.username;
        const page = await eventually(
            async () => (await t.puter.teams.listActivity(team.uid, { category: 'team', limit: 200 })) as Page<Entry>,
            (p) => p.items.some(recorded),
        );
        t.assert.ok(page.items.some(recorded), 'the change should be recorded with who made it');
    },

    'listOwnActivity lists what the caller did and what was done to them': async (t) => {
        const team = await makeTeam(t, 'ownactivity');
        const username = `tso${tag()}`;
        await t.puter.teams.createMember(team.uid, { username });
        const me = t.env.users.user.username;

        // Records between two other accounts need a third session; the
        // server's own tests cover that exclusion.
        type Entry = { username: string | null; targetUsername: string | null; ref?: unknown; held?: unknown };
        const provisioned = (e: Entry) => e.username === me && e.targetUsername === username;
        const mine = await eventually(
            async () => (await t.puter.teams.listOwnActivity(team.uid, { limit: 200 })) as Page<Entry>,
            (p) => p.items.some(provisioned),
        );
        t.assert.ok(
            mine.items.some(provisioned),
            "the caller's provisioning of the account should be in their own records",
        );
        t.assert.ok(
            mine.items.every((e) => e.username === me || e.targetUsername === me),
            'every record should have the caller as the actor or the target',
        );
        t.assert.ok(
            mine.items.every((e) => !('ref' in e) && !('held' in e)),
            'own records should carry no ref or held',
        );
    },

    'policies are set, resolved for a member, listed and cleared': onOther(async (t) => {
        const team = await makeTeam(t, 'policies');
        const username = `tsq${tag()}`;
        await t.puter.teams.createMember(team.uid, { username });
        const uuid = await uuidOf(t, team.uid, username);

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
        const layers = ((await t.puter.teams.listPolicies(team.uid)) as Page<{ scope: string }>).items;
        t.assert.equal(layers.map((l) => l.scope).join(), 'team');
    }),

    'a policy someone else changed since is not replaced or cleared': onOther(async (t) => {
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
        const [layer] = ((await teams.listPolicies(team.uid)) as Page<{ policy: object; updatedAt: number }>).items;
        t.assert.deepEqual(layer.policy, { email: false });
        await teams.clearPolicy(team.uid, 'team', { ifUpdatedAt: layer.updatedAt });
        t.assert.equal(((await teams.listPolicies(team.uid)) as Page<unknown>).items.length, 0);
    }),

    'a subteam admin role is set and the subteam\'s candidates are listed': onOther(async (t) => {
        const team = await makeTeam(t, 'subadmin');
        const username = `tsa${tag()}`;
        await t.puter.teams.createMember(team.uid, { username });
        const uuid = await uuidOf(t, team.uid, username);
        const subteam = (await t.puter.teams.createSubteam(team.uid, { name: 'Admins' })) as { uid: string };
        const candidate = async () =>
            ((await t.puter.teams.listSubteamCandidates(team.uid, subteam.uid, { search: username })) as Page<{
                uuid: string; inSubteam: boolean;
            }>).items.find((c) => c.uuid === uuid);

        t.assert.equal((await candidate())?.inSubteam, false);
        await t.puter.teams.addSubteamMember(team.uid, subteam.uid, uuid);
        t.assert.equal((await candidate())?.inSubteam, true);
        t.assert.deepEqual(
            await t.puter.teams.setSubteamMemberRole(team.uid, subteam.uid, uuid, 'admin'),
            { userUuid: uuid, role: 'admin' },
        );
        const row = ((await t.puter.teams.listSubteamMembers(team.uid, subteam.uid)) as Page<{ uuid: string; role?: string | null }>)
            .items.find((m) => m.uuid === uuid);
        t.assert.equal(row?.role, 'admin');
        await t.puter.teams.setSubteamMemberRole(team.uid, subteam.uid, uuid, null);
    }),

    'a subteam role for an account outside the subteam rejects': async (t) => {
        const team = await sharedTeam(t);
        const subteam = (await t.puter.teams.createSubteam(team.uid, { name: 'Empty' })) as { uid: string };
        await t.assert.rejects(
            () => t.puter.teams.setSubteamMemberRole(team.uid, subteam.uid, 'not-a-member', 'admin'),
            'an account outside the subteam should reject',
        );
    },

    'a policy with an unknown setting rejects': async (t) => {
        const team = await sharedTeam(t);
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
            t.assert.equal(await codeOf(() => teams.getAppConfig(team.uid)), 'forbidden');

            await runAsApp(async () => {
                const { items: [entry] } = await teams.listDirectory(team.uid);
                t.assert.equal(entry.username, t.env.users.other.username);
                t.assert.equal(entry.role, 'owner');
                t.assert.deepEqual(await teams.getDirectoryEntry(team.uid, entry.uuid), entry);
                t.assert.equal(
                    await codeOf(() => teams.getDirectoryEntry(team.uid, `missing-${tag()}`)),
                    'not_a_team_member',
                );

                const none = { config: null, setByOwner: false };
                t.assert.deepEqual(await teams.getAppConfig(team.uid), none);
                const saved = { config: { workspaceId: 'ws-2' }, setByOwner: true };
                t.assert.deepEqual(await teams.setAppConfig(team.uid, { workspaceId: 'ws-2' }), saved);
                t.assert.deepEqual(await teams.getAppConfig(team.uid), saved);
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
            // Not from the directory: opening it would let this app read the team.
            const owner = (await membersOf(t, team.uid)).find((m) => m.role === 'owner')!;
            t.assert.equal(on.appsManageEnabled, true);

            await runAsApp(async () => {
                // The owner hasn't granted this app the team; consent would allow reads.
                t.assert.equal(
                    await codeOf(() => teams.get(team.uid)),
                    'app_management_consent_required',
                );
                // Consent never covers disabling a member.
                t.assert.equal(
                    await codeOf(() => teams.disableMember(team.uid, owner.uuid)),
                    'app_action_not_allowed',
                );
                t.assert.equal(
                    await codeOf(() => teams.update(team.uid, { appsManageEnabled: false })),
                    'user_session_required',
                );
            });
            t.assert.equal((await teams.get(team.uid)).appsManageEnabled, true);
        }),

    'listDirectory with ifVersion answers unchanged at the current version': async (t) =>
        asOther(t, async () => {
            const { teams } = t.puter;
            const team = await makeTeam(t, 'version');
            t.assert.equal(await codeOf(() => teams.listDirectory(team.uid)), 'team_directory_closed');
            // Switching the directory on is itself a change.
            await teams.update(team.uid, { directoryEnabled: true });
            const page = await teams.listDirectory(team.uid);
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
        const team = await sharedTeam(t);
        const resp = await fetch(`${t.env.apiOrigin}/teams/${team.uid}`, {
            headers: { Authorization: `Bearer ${t.env.users.other.token}` },
        });
        t.assert.ok(resp.status >= 400, `a non-member read should be refused, got ${resp.status}`);
    },
}));
