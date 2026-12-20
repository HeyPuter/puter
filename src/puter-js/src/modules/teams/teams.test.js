import { beforeEach, describe, expect, it, vi } from 'vitest';

// Every method reaches the backend through the shared helper, so mocking it
// exercises the real module against a scripted `/teams` without a server.
const mockReq = vi.fn();
vi.mock('./lib/req.js', async (importOriginal) => ({
    ...await importOriginal(),
    req: (...args) => mockReq(...args),
}));

const { TeamsModule } = await import('./index.js');

const TEAM_ROW = {
    uid: 't-1',
    name: 'Acme',
    handle: 'acme',
    is_owner: true,
    role: 'owner',
    created_at: '2026-01-01T00:00:00Z',
};

const TEAM = {
    uid: 't-1',
    name: 'Acme',
    handle: 'acme',
    isOwner: true,
    role: 'owner',
    directoryEnabled: false,
    require2fa: false,
    createdAt: '2026-01-01T00:00:00Z',
};

const member = username => ({ username, org_owned: true, created_at: '2026-01-02T00:00:00Z' });

let teams;

/** Replies per route, so a test says what the backend holds, not call order. */
const routes = (table) => {
    mockReq.mockImplementation(async (_puter, method, route, opts = {}) => {
        const key = `${method} ${route}`;
        const handler = table[key];
        if ( ! handler ) throw new Error(`unexpected request: ${key}`);
        return typeof handler === 'function' ? handler(opts) : handler;
    });
};

/** The route and options of the nth request the module made. */
const call = (n = 0) => {
    const [, method, route, opts] = mockReq.mock.calls[n];
    return { method, route, ...opts };
};

beforeEach(() => {
    mockReq.mockReset();
    teams = new TeamsModule({ APIOrigin: 'https://api.test' });
});

describe('teams', () => {
    it('creates a team and returns it in camelCase', async () => {
        routes({ 'POST /teams': TEAM_ROW });
        await expect(teams.create({ name: 'Acme', handle: 'acme' })).resolves.toEqual(TEAM);
        expect(call().body).toEqual({ name: 'Acme', handle: 'acme' });
    });

    it('omits `handle` from the body when it was not given', async () => {
        routes({ 'POST /teams': TEAM_ROW });
        await teams.create({ name: 'Acme' });
        expect(call().body).toEqual({ name: 'Acme' });
    });

    it('refuses a blank name without making a request', async () => {
        await expect(teams.create({ name: '  ' })).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('gets, updates and deletes by uid', async () => {
        routes({
            'GET /teams/t-1': TEAM_ROW,
            'PUT /teams/t-1': { ...TEAM_ROW, name: 'Acme Inc' },
            'DELETE /teams/t-1': { success: true },
        });
        await expect(teams.get('t-1')).resolves.toEqual(TEAM);
        await expect(teams.update('t-1', { name: 'Acme Inc' })).resolves.toEqual({ ...TEAM, name: 'Acme Inc' });
        await expect(teams.delete('t-1')).resolves.toBeUndefined();
        expect(call(1).body).toEqual({ name: 'Acme Inc' });
    });

    it('sets, clears and reads policies by who they are for', async () => {
        const layer = { scope: 'role', scopeId: 'admin', username: null, policy: { ai: false }, updatedAt: 1 };
        const resolved = { policy: { ai: false }, sources: { ai: 'role' } };
        routes({
            'PUT /teams/t-1/policies/team': { ...layer, scope: 'team', scopeId: null },
            'PUT /teams/t-1/policies/role/admin': layer,
            'DELETE /teams/t-1/policies/user/u-1': { ...layer, policy: {} },
            'GET /teams/t-1/members/u-1/policy': resolved,
        });
        await expect(teams.setPolicy('t-1', 'team', { ai: false })).resolves.toMatchObject({ scope: 'team' });
        await expect(teams.setPolicy('t-1', { role: 'admin' }, { ai: false })).resolves.toEqual(layer);
        await expect(teams.clearPolicy('t-1', { userUuid: 'u-1' })).resolves.toBeUndefined();
        await expect(teams.getMemberPolicy('t-1', 'u-1')).resolves.toEqual(resolved);
        expect(call().body).toEqual({ policy: { ai: false } });
    });

    it.each([7, null])('changes policies only while `updatedAt` is %j', async (ifUpdatedAt) => {
        routes({
            'PUT /teams/t-1/policies/team': { scope: 'team', updatedAt: 8 },
            'DELETE /teams/t-1/policies/team': { scope: 'team', updatedAt: null },
        });
        await teams.setPolicy('t-1', 'team', { ai: false }, { ifUpdatedAt });
        await teams.clearPolicy('t-1', 'team', { ifUpdatedAt });
        expect(call(0).body).toEqual({ policy: { ai: false }, ifUpdatedAt });
        expect(call(1).body).toEqual({ ifUpdatedAt });
    });

    it.each([undefined, 'member', {}, { role: '' }, { userUuid: '' }])(
        'refuses the policy target %j without making a request',
        async (target) => {
            await expect(teams.setPolicy('t-1', target, {})).rejects.toMatchObject({ code: 'invalid_request' });
            expect(mockReq).not.toHaveBeenCalled();
        },
    );

    it('lists policies with the apps they name', async () => {
        const page = { items: [{ scope: 'team' }], apps: [{ uid: 'app-1' }] };
        routes({ 'GET /teams/t-1/policies': page });
        await expect(teams.listPolicies('t-1', { cursor: null })).resolves.toEqual(page);
        await expect(teams.listPolicies('t-1', { limit: 5 })).resolves.toEqual(page.items);
    });

    it('shows managers whether apps may manage the team, and turns it on and off', async () => {
        routes({
            'GET /teams/t-1': { ...TEAM_ROW, appsManageEnabled: true },
            'PUT /teams/t-1': ({ body }) => ({ ...TEAM_ROW, appsManageEnabled: body.appsManageEnabled }),
        });
        await expect(teams.get('t-1')).resolves.toEqual({ ...TEAM, appsManageEnabled: true });
        await expect(teams.update('t-1', { appsManageEnabled: false }))
            .resolves.toEqual({ ...TEAM, appsManageEnabled: false });
        expect(call(1).body).toEqual({ appsManageEnabled: false });
    });

    it('leaves `appsManageEnabled` out for a member, whom the server tells nothing', async () => {
        routes({ 'GET /teams/t-1': { ...TEAM_ROW, is_owner: false, role: 'member' } });
        const team = await teams.get('t-1');
        expect(team).not.toHaveProperty('appsManageEnabled');
    });

    it('passes an app`s refusal code through, for the app to explain', async () => {
        routes({
            'POST /teams/t-1/members/bob/disable': () => {
                throw Object.assign(new Error('The team owner has not allowed apps to manage this team'), {
                    code: 'app_management_disabled',
                });
            },
        });
        await expect(teams.disableMember('t-1', 'bob')).rejects.toMatchObject({ code: 'app_management_disabled' });
    });

    it('sends `handle: null` on update, which releases the handle', async () => {
        routes({ 'PUT /teams/t-1': { ...TEAM_ROW, handle: null } });
        await expect(teams.update('t-1', { handle: null })).resolves.toMatchObject({ handle: null });
        expect(call().body).toEqual({ handle: null });
    });

    it('encodes a uid into the path', async () => {
        routes({ 'GET /teams/t%2F1': TEAM_ROW });
        await expect(teams.get('t/1')).resolves.toEqual(TEAM);
    });

    it('refuses a blank uid without making a request', async () => {
        await expect(teams.get('')).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });
});

describe('list forms', () => {
    const page1 = { items: [member('ann'), member('bob')], cursor: 'c-2' };
    const page2 = { items: [member('cat')] };

    const paged = () => routes({
        'GET /teams/t-1/members': ({ query }) => (query.cursor === 'c-2' ? page2 : page1),
    });

    it('returns a plain array with no options, following the cursor itself', async () => {
        paged();
        const result = await teams.listMembers('t-1');
        expect(Array.isArray(result)).toBe(true);
        expect(result.map(m => m.username)).toEqual(['ann', 'bob', 'cat']);
        expect(mockReq).toHaveBeenCalledTimes(2);
    });

    it('keeps the seat uuid, which the plan action is keyed on', async () => {
        routes({ 'GET /teams/t-1/members': { items: [
            { username: 'ann', org_owned: true, created_at: 'x', uuid: 'u-1' },
        ] } });
        const [member] = await teams.listMembers('t-1');
        expect(member.uuid).toBe('u-1');
    });

    it('omits it entirely when the server withheld it', async () => {
        // A non-owner gets no uuids; `undefined` must not become a key.
        routes({ 'GET /teams/t-1/members': { items: [
            { username: 'ann', org_owned: true, created_at: 'x' },
        ] } });
        const [member] = await teams.listMembers('t-1');
        expect('uuid' in member).toBe(false);
    });

    it('carries passwordPending when the row has it, true or false', async () => {
        routes({ 'GET /teams/t-1/members': { items: [
            { username: 'ann', org_owned: true, created_at: 'x', uuid: 'u-1', password_pending: true },
            { username: 'bob', org_owned: false, created_at: 'x', uuid: 'u-2', password_pending: false },
            { username: 'cat', org_owned: true, created_at: 'x' },
        ] } });
        const [ann, bob, cat] = await teams.listMembers('t-1');
        expect(ann.passwordPending).toBe(true);
        expect(bob.passwordPending).toBe(false);
        expect('passwordPending' in cat).toBe(false);
    });

    it('carries twoFactor when the row has it, true or false', async () => {
        routes({ 'GET /teams/t-1/members': { items: [
            { username: 'ann', twoFactor: true },
            { username: 'bob', twoFactor: false },
            { username: 'cat' },
        ] } });
        const [ann, bob, cat] = await teams.listMembers('t-1');
        expect([ann.twoFactor, bob.twoFactor]).toEqual([true, false]);
        expect('twoFactor' in cat).toBe(false);
    });

    it('drops a non-boolean password_pending rather than coercing it', async () => {
        routes({ 'GET /teams/t-1/members': { items: [1, 'true', null].map((value, i) => (
            { username: `u${i}`, org_owned: true, created_at: 'x', password_pending: value }
        )) } });
        const members = await teams.listMembers('t-1');
        expect(members).toHaveLength(3);
        for (const m of members) expect('passwordPending' in m).toBe(false);
    });

    it('keeps a false orgOwned for an account caller', async () => {
        routes({ 'GET /teams/t-1/members': { items: [
            { username: 'ann', org_owned: false, created_at: 'x', uuid: 'u-1' },
        ] } });
        const [member] = await teams.listMembers('t-1');
        expect(member).toEqual({ username: 'ann', orgOwned: false, createdAt: 'x', uuid: 'u-1' });
    });

    it('maps an app caller`s username-only row to exactly `{ username }`', async () => {
        routes({ 'GET /teams/t-1/members': { items: [{ username: 'ann' }] } });
        const [member] = await teams.listMembers('t-1');
        expect(member).toEqual({ username: 'ann' });
        expect(Object.keys(member)).toEqual(['username']);
    });

    it('returns the page envelope when a cursor is passed', async () => {
        paged();
        const result = await teams.listMembers('t-1', { cursor: null });
        expect(result).toEqual({
            cursor: 'c-2',
            items: [
                { username: 'ann', orgOwned: true, createdAt: '2026-01-02T00:00:00Z' },
                { username: 'bob', orgOwned: true, createdAt: '2026-01-02T00:00:00Z' },
            ],
        });
        expect(mockReq).toHaveBeenCalledTimes(1);
    });

    it('searches by username, on every kind of call', async () => {
        paged();
        await teams.listMembers('t-1', { search: 'an' });
        await teams.listMembers('t-1', { search: 'an', cursor: null });
        expect(mockReq.mock.calls.every(([, , , { query }]) => query.search === 'an')).toBe(true);
    });

    it('says which accounts are suspended, where the server does', async () => {
        routes({ 'GET /teams/t-1/members': { items: [
            { username: 'ann', org_owned: true, created_at: 'x', disabled: true },
        ] } });
        const [member] = await teams.listMembers('t-1');
        expect(member.disabled).toBe(true);
    });

    it('resumes from a cursor', async () => {
        paged();
        const result = await teams.listMembers('t-1', { cursor: 'c-2' });
        expect(result.items.map(m => m.username)).toEqual(['cat']);
        expect(result.cursor).toBeUndefined();
    });

    it('streams page envelopes under `stream: true`', async () => {
        paged();
        const seen = [];
        for await ( const page of teams.listMembers('t-1', { stream: true }) ) {
            seen.push(page.items.map(m => m.username));
        }
        expect(seen).toEqual([['ann', 'bob'], ['cat']]);
    });

    it('caps at one page and still returns an array when only `limit` is given', async () => {
        paged();
        const result = await teams.listMembers('t-1', { limit: 2 });
        expect(result.map(m => m.username)).toEqual(['ann', 'bob']);
        expect(mockReq).toHaveBeenCalledTimes(1);
        expect(call().query.limit).toBe(2);
    });

    it('refuses `offset`, which these keyset routes would ignore', () => {
        expect(() => teams.listMembers('t-1', { offset: 10 })).toThrow(/offset/);
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('lists teams from `/teams`', async () => {
        routes({ 'GET /teams': { items: [TEAM_ROW] } });
        await expect(teams.list()).resolves.toEqual([TEAM]);
    });

    it('maps audit entries and reads the caller-only route separately', async () => {
        const row = {
            action: 'disable_member',
            reason: null,
            username: 'bob',
            actor_username: 'ann',
            created_at: '2026-01-03T00:00:00Z',
        };
        routes({
            'GET /teams/t-1/audit': { items: [row] },
            'GET /teams/t-1/audit/me': { items: [] },
        });
        await expect(teams.listAudit('t-1')).resolves.toEqual([{
            action: 'disable_member',
            reason: null,
            username: 'bob',
            actorUsername: 'ann',
            createdAt: '2026-01-03T00:00:00Z',
        }]);
        await expect(teams.listOwnAudit('t-1')).resolves.toEqual([]);
    });
});

describe('members', () => {
    it('provisions an account and surfaces the one-time credential', async () => {
        routes({ 'POST /teams/t-1/members': { username: 'bob', temporary_password: 'hunter2' } });
        await expect(teams.createMember('t-1', { username: 'bob', email: 'bob@example.com' }))
            .resolves.toEqual({ username: 'bob', temporaryPassword: 'hunter2' });
        expect(call().body).toEqual({ username: 'bob', email: 'bob@example.com' });
    });

    it('provisions with no email, omitting the key rather than sending empty', async () => {
        routes({ 'POST /teams/t-1/members': { username: 'bob', temporary_password: 'hunter2' } });
        await expect(teams.createMember('t-1', { username: 'bob' }))
            .resolves.toEqual({ username: 'bob', temporaryPassword: 'hunter2' });
        expect(call().body).toEqual({ username: 'bob' });
    });

    it('treats a blank email as absent', async () => {
        routes({ 'POST /teams/t-1/members': { username: 'bob', temporary_password: 'hunter2' } });
        await teams.createMember('t-1', { username: 'bob', email: '   ' });
        expect(call().body).toEqual({ username: 'bob' });
    });

    it('refuses a non-string email without making a request', async () => {
        await expect(teams.createMember('t-1', { username: 'bob', email: 42 }))
            .rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('still refuses a member without a username', async () => {
        await expect(teams.createMember('t-1', {}))
            .rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('reissues an activation credential', async () => {
        routes({ 'POST /teams/t-1/members/bob/activation': { temporary_password: 'hunter3' } });
        await expect(teams.resendActivation('t-1', 'bob'))
            .resolves.toEqual({ username: 'bob', temporaryPassword: 'hunter3' });
    });

    it('passes an activated account\'s refusal through untouched', async () => {
        routes({
            'POST /teams/t-1/members/bob/activation': () => {
                throw Object.assign(new Error('That account is already activated'), { code: 'conflict' });
            },
        });
        await expect(teams.resendActivation('t-1', 'bob')).rejects.toMatchObject({ code: 'conflict' });
    });

    it('disables and enables an account', async () => {
        routes({
            'POST /teams/t-1/members/bob/disable': { success: true },
            'POST /teams/t-1/members/bob/enable': { success: true },
        });
        await expect(teams.disableMember('t-1', 'bob')).resolves.toBeUndefined();
        await expect(teams.enableMember('t-1', 'bob')).resolves.toBeUndefined();
    });

    it('gives and takes the admin role', async () => {
        const bodies = [];
        routes({
            'PUT /teams/t-1/members/bob/role': ({ body }) => {
                bodies.push(body);
                return { username: 'bob', role: body.role ?? 'member' };
            },
        });
        await expect(teams.setMemberRole('t-1', 'bob', 'admin')).resolves.toBeUndefined();
        await expect(teams.setMemberRole('t-1', 'bob', null)).resolves.toBeUndefined();
        expect(bodies).toEqual([{ role: 'admin' }, { role: null }]);
    });

    it('refuses a blank username without making a request', async () => {
        await expect(teams.disableMember('t-1', '')).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('returns the reset credential once, and only that', async () => {
        routes({ 'POST /teams/t-1/members/bob/password-reset': { temporary_password: 'tmp-abc123' } });
        await expect(teams.resetPassword('t-1', 'bob')).resolves.toEqual({
            username: 'bob',
            temporaryPassword: 'tmp-abc123',
        });
    });

    it('deletes a member, and surfaces the disable-first refusal', async () => {
        routes({ 'DELETE /teams/t-1/members/bob': { success: true } });
        await expect(teams.deleteMemberAccount('t-1', 'bob')).resolves.toBeUndefined();

        routes({
            'DELETE /teams/t-1/members/bob': () => {
                throw Object.assign(new Error('Disable the account before deleting it'), { code: 'account_must_be_disabled_first' });
            },
        });
        await expect(teams.deleteMemberAccount('t-1', 'bob')).rejects.toMatchObject({ code: 'account_must_be_disabled_first' });
    });
});

describe('directory', () => {
    it('lists colleagues, mapping the row to the public shape', async () => {
        routes({
            'GET /teams/t-1/directory': {
                items: [
                    { username: 'ana', uuid: 'u-1', role: 'owner' },
                    { username: 'bo', uuid: 'u-2', role: 'member', extra: 'dropped' },
                ],
            },
        });
        await expect(teams.listDirectory('t-1')).resolves.toEqual([
            { username: 'ana', uuid: 'u-1', role: 'owner' },
            { username: 'bo', uuid: 'u-2', role: 'member' },
        ]);
    });

    it('keeps the version on a page', async () => {
        routes({
            'GET /teams/t-1/directory': {
                items: [{ username: 'ana', uuid: 'u-1', role: 'owner' }],
                cursor: 'next',
                version: 7,
            },
        });
        await expect(teams.listDirectory('t-1', { cursor: null })).resolves.toEqual({
            items: [{ username: 'ana', uuid: 'u-1', role: 'owner' }],
            cursor: 'next',
            version: 7,
        });
    });

    it('sends ifVersion and passes on an unchanged answer', async () => {
        routes({
            'GET /teams/t-1/directory': ({ query }) => (query.ifVersion === 7
                ? { version: 7, unchanged: true }
                : { items: [{ username: 'ana', uuid: 'u-1', role: 'owner', extra: 'dropped' }], version: 8 }),
        });
        await expect(teams.listDirectory('t-1', { ifVersion: 7 })).resolves.toEqual({ unchanged: true, version: 7 });
        expect(call(0).query).toMatchObject({ ifVersion: 7 });
        await expect(teams.listDirectory('t-1', { ifVersion: 6, limit: 10 })).resolves.toEqual({
            items: [{ username: 'ana', uuid: 'u-1', role: 'owner' }],
            version: 8,
        });
        expect(call(1).query).toMatchObject({ ifVersion: 6, limit: 10 });
    });

    it('resolves a page without a version, from a server that keeps none, as it came', async () => {
        routes({ 'GET /teams/t-1/directory': { items: [{ username: 'ana', uuid: 'u-1', role: null }], cursor: 'c' } });
        const page = await teams.listDirectory('t-1', { ifVersion: 3 });
        expect(page).toEqual({ items: [{ username: 'ana', uuid: 'u-1', role: null }], cursor: 'c' });
        expect('version' in page).toBe(false);
    });

    it('refuses an ifVersion that is not a non-negative integer, or one with stream', () => {
        for ( const ifVersion of [-1, 1.5, '3', NaN, Number.MAX_SAFE_INTEGER + 1] ) {
            expect(() => teams.listDirectory('t-1', { ifVersion })).toThrow(expect.objectContaining({ code: 'invalid_request' }));
        }
        expect(() => teams.listDirectory('t-1', { ifVersion: 1, stream: true })).toThrow(expect.objectContaining({ code: 'invalid_request' }));
        expect(() => teams.listDirectory('t-1', { ifVersion: 1, offset: 5 })).toThrow(expect.objectContaining({ code: 'invalid_request' }));
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('gets one colleague by uuid', async () => {
        const ana = { username: 'ana', uuid: 'u-1', role: 'admin' };
        routes({
            'GET /teams/t-1/directory/u-1': ana,
            'GET /teams/t-1/directory/a%2Fb': () => {
                throw Object.assign(new Error('Not a member of this team'), { code: 'not_a_team_member' });
            },
        });
        await expect(teams.getDirectoryEntry('t-1', 'u-1')).resolves.toEqual(ana);
        await expect(teams.getDirectoryEntry('t-1', 'a/b')).rejects.toMatchObject({ code: 'not_a_team_member' });
        // A blank one would be the list's route.
        await expect(teams.getDirectoryEntry('t-1', '')).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).toHaveBeenCalledTimes(2);
    });

    it('surfaces the closed directory as the same not-found the API gives', async () => {
        routes({
            'GET /teams/t-1/directory': () => {
                throw Object.assign(new Error('Team not found'), { code: 'team_not_found' });
            },
        });
        await expect(teams.listDirectory('t-1')).rejects.toMatchObject({ code: 'team_not_found' });
    });

    it('sends the toggle as the snake_case the route expects', async () => {
        routes({ 'PUT /teams/t-1': { ...TEAM_ROW, directory_enabled: true } });
        const res = await teams.update('t-1', { directoryEnabled: true });
        expect(call().body).toEqual({ directory_enabled: true });
        expect(res.directoryEnabled).toBe(true);
    });

    it('sends the 2FA rule as snake_case too, and reads it back', async () => {
        routes({ 'PUT /teams/t-1': { ...TEAM_ROW, require_2fa: true } });
        const res = await teams.update('t-1', { require2fa: true });
        expect(call().body).toEqual({ require_2fa: true });
        expect(res.require2fa).toBe(true);
    });

    it('resets a member second factor by username', async () => {
        routes({ 'POST /teams/t-1/members/bob/2fa-reset': { success: true } });
        await expect(teams.resetTwoFactor('t-1', 'bob')).resolves.toBeUndefined();
        expect(call().route).toBe('/teams/t-1/members/bob/2fa-reset');
    });

    it('encodes a username into the 2FA reset path', async () => {
        routes({ 'POST /teams/t-1/members/a%2Fb/2fa-reset': { success: true } });
        await teams.resetTwoFactor('t-1', 'a/b');
        expect(call().route).toBe('/teams/t-1/members/a%2Fb/2fa-reset');
    });
});

describe('app data', () => {
    it('reads, replaces and deletes the record of a team', async () => {
        const data = { orgId: 'o-1' };
        routes({
            'GET /teams/t-1/app-data': { data },
            'PUT /teams/t-1/app-data': { data },
            'DELETE /teams/t-1/app-data': { data: null },
        });
        await expect(teams.getAppData('t-1')).resolves.toEqual(data);
        await expect(teams.setAppData('t-1', data)).resolves.toBeUndefined();
        await expect(teams.deleteAppData('t-1')).resolves.toBeUndefined();
        expect(call(1).body).toEqual({ data });
        expect(call(2).body).toBeUndefined();
    });

    it('is null where the app keeps nothing', async () => {
        routes({ 'GET /teams/t-1/app-data': { data: null } });
        await expect(teams.getAppData('t-1')).resolves.toBeNull();
    });

    it.each([undefined, null, 'text', 3, ['a']])('refuses to set %j without making a request', async (data) => {
        await expect(teams.setAppData('t-1', data)).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('needs a team', async () => {
        for ( const run of [() => teams.getAppData(''), () => teams.setAppData('', {}), () => teams.deleteAppData('')] )
            await expect(run()).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });
});

describe('app config', () => {
    it('reads, replaces and deletes the config of a team', async () => {
        const config = { orgId: 'o-1' };
        routes({
            'GET /teams/t-1/app-config': { config, setByOwner: true },
            'PUT /teams/t-1/app-config': { config, setByOwner: false },
            'DELETE /teams/t-1/app-config': { config: null, setByOwner: false },
        });
        await expect(teams.getAppConfig('t-1')).resolves.toEqual({ config, setByOwner: true });
        await expect(teams.setAppConfig('t-1', config)).resolves.toEqual({ config, setByOwner: false });
        await expect(teams.deleteAppConfig('t-1')).resolves.toBeUndefined();
        expect(call(1).body).toEqual({ config });
        expect(call(2).body).toBeUndefined();
    });

    it('is an envelope with a null config where the app keeps nothing', async () => {
        routes({ 'GET /teams/t-1/app-config': { config: null, setByOwner: false } });
        await expect(teams.getAppConfig('t-1')).resolves.toEqual({ config: null, setByOwner: false });
    });

    it('reads a missing or non-boolean flag as not the owner`s', async () => {
        routes({ 'GET /teams/t-1/app-config': { config: { setByOwner: true }, setByOwner: 'yes' } });
        await expect(teams.getAppConfig('t-1')).resolves.toEqual({
            config: { setByOwner: true },
            setByOwner: false,
        });
    });

    it.each([undefined, null, 'text', 3, true, ['a']])('refuses to set %j without making a request', async (config) => {
        await expect(teams.setAppConfig('t-1', config)).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it.each([
        ['a Map', new Map([['a', 1]])],
        ['a Set', new Set([1])],
        ['a Date', new Date(0)],
        ['a class instance', new (class Settings { a = 1; })()],
    ])('refuses to set %s without making a request', async (_, config) => {
        await expect(teams.setAppConfig('t-1', config)).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('sets an object made without a prototype', async () => {
        const config = Object.assign(Object.create(null), { orgId: 'o-1' });
        routes({ 'PUT /teams/t-1/app-config': { config: { orgId: 'o-1' }, setByOwner: true } });
        await expect(teams.setAppConfig('t-1', config)).resolves.toEqual({
            config: { orgId: 'o-1' },
            setByOwner: true,
        });
        expect(call(0).body).toEqual({ config });
    });

    it('needs a team', async () => {
        for ( const run of [() => teams.getAppConfig(''), () => teams.setAppConfig('', {}), () => teams.deleteAppConfig('')] )
            await expect(run()).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('leaves getAppData returning the bare record, whatever else it is passed', async () => {
        const data = { data: { workspaceId: 'w' }, setByOwner: true };
        routes({ 'GET /teams/t-1/app-data': { data } });
        await expect(teams.getAppData('t-1', { includeSetByOwner: true })).resolves.toEqual(data);
        expect(teams.getAppData.length).toBe(1);
    });
});

describe('activity log holds', () => {
    const HOLDS = 'POST /teams/t-1/audit/holds';
    const RELEASE = 'POST /teams/t-1/audit/holds/release';

    it('holds records by ref in one request', async () => {
        routes({ [HOLDS]: { held: 2 } });
        await expect(teams.placeAuditHold('t-1', { refs: ['r1', 'r2'] })).resolves.toEqual({ held: 2 });
        expect(mockReq).toHaveBeenCalledTimes(1);
        expect(call().body).toEqual({ refs: ['r1', 'r2'] });
    });

    it('follows the cursor and adds up the counts', async () => {
        routes({
            [HOLDS]: ({ body }) => {
                if ( ! body.cursor ) return { held: 20000, cursor: 'c-1' };
                return body.cursor === 'c-1' ? { held: 20000, cursor: 'c-2' } : { held: 5 };
            },
        });
        await expect(teams.placeAuditHold('t-1', { all: true })).resolves.toEqual({ held: 40005 });
        expect(mockReq.mock.calls.map(([, , , opts]) => opts.body)).toEqual([
            { all: true },
            { all: true, cursor: 'c-1' },
            { all: true, cursor: 'c-2' },
        ]);
    });

    it('sends a filter and resolves one step when given a cursor', async () => {
        routes({ [HOLDS]: { held: 3, cursor: 'c-1' } });
        const filter = { category: 'file', since: 10, action: undefined };
        await expect(teams.placeAuditHold('t-1', { filter }, { cursor: null }))
            .resolves.toEqual({ held: 3, cursor: 'c-1' });
        expect(call().body).toEqual({ filter: { category: 'file', since: 10 } });

        mockReq.mockClear();
        await teams.placeAuditHold('t-1', { filter }, { cursor: 'c-1' });
        expect(call().body).toEqual({ filter: { category: 'file', since: 10 }, cursor: 'c-1' });
    });

    it('sums released and pastRetention across calls', async () => {
        routes({
            [RELEASE]: ({ body }) => (body.cursor
                ? { released: 4, pastRetention: 1 }
                : { released: 20000, pastRetention: 7, cursor: 'c-1' }),
        });
        await expect(teams.releaseAuditHold('t-1', { filter: { username: 'ann' } }))
            .resolves.toEqual({ released: 20004, pastRetention: 8 });
    });

    it('stops with the error of a call partway through', async () => {
        const error = Object.assign(new Error('Holds are not available'), { code: 'audit_holds_unavailable' });
        routes({
            [HOLDS]: ({ body }) => {
                if ( body.cursor ) throw error;
                return { held: 20000, cursor: 'c-1' };
            },
        });
        await expect(teams.placeAuditHold('t-1', { all: true })).rejects.toBe(error);
        expect(mockReq).toHaveBeenCalledTimes(2);
    });

    it('checks the scope before sending', async () => {
        const bad = [
            undefined,
            {},
            { refs: [] },
            { refs: ['r1', ''] },
            { refs: Array.from({ length: 1001 }, (_, i) => `r${i}`) },
            { refs: ['r1'], all: true },
            { filter: {} },
            { filter: { category: '' } },
            { filter: { since: -1 } },
            { filter: { since: 1.5 } },
            { filter: { colour: 'red' } },
            { all: false },
            { all: true, extra: 1 },
        ];
        for ( const scope of bad ) {
            await expect(teams.placeAuditHold('t-1', scope)).rejects.toMatchObject({ code: 'invalid_request' });
            await expect(teams.releaseAuditHold('t-1', scope)).rejects.toMatchObject({ code: 'invalid_request' });
        }
        await expect(teams.placeAuditHold('', { all: true })).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(teams.placeAuditHold('t-1', { refs: ['r1'] }, { cursor: 'c-1' }))
            .rejects.toMatchObject({ code: 'invalid_request' });
        await expect(teams.placeAuditHold('t-1', { all: true }, { cursor: '' }))
            .rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });
});

describe('activity log', () => {
    it('lists records with the held filter and the log filter', async () => {
        const record = { id: 'e1', ref: 'r1', action: 'file.opened', held: true };
        routes({ 'GET /teams/t-1/audit/log': { items: [record], cursor: 'c-2' } });
        await expect(teams.listActivityLog('t-1', { cursor: null, held: true, category: 'file', limit: 50 }))
            .resolves.toEqual({ items: [record], cursor: 'c-2' });
        expect(call().query).toEqual({ held: true, category: 'file', limit: 50, cursor: null });
    });

    it('sends the filter with every page of a plain list', async () => {
        routes({
            'GET /teams/t-1/audit/log': ({ query }) => (query.cursor
                ? { items: [{ ref: 'r2' }] }
                : { items: [{ ref: 'r1' }], cursor: 'c-2' }),
        });
        await expect(teams.listActivityLog('t-1', { held: false })).resolves.toEqual([{ ref: 'r1' }, { ref: 'r2' }]);
        expect(mockReq.mock.calls.every(([, , , opts]) => opts.query.held === false)).toBe(true);
    });

    it('refuses a bad filter or an offset', async () => {
        for ( const options of [{ held: 'yes' }, { since: 'now' }, { offset: 5 }] )
            expect(() => teams.listActivityLog('t-1', options)).toThrow(expect.objectContaining({ code: 'invalid_request' }));
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('reads and changes the settings', async () => {
        const settings = { retentionDays: 180, standingHold: false, holdsAvailable: true };
        routes({
            'GET /teams/t-1/audit/settings': settings,
            'PUT /teams/t-1/audit/settings': { ...settings, standingHold: false, pastRetention: 12 },
        });
        await expect(teams.getAuditSettings('t-1')).resolves.toEqual(settings);
        await expect(teams.setAuditSettings('t-1', { standingHold: false }))
            .resolves.toMatchObject({ pastRetention: 12 });
        expect(call(1).body).toEqual({ retentionDays: undefined, standingHold: false });
    });

    it('checks the settings before sending', async () => {
        for ( const change of [{}, { retentionDays: 29 }, { retentionDays: 3651 }, { retentionDays: 90.5 }, { standingHold: 'on' }, { export: {} }] )
            await expect(teams.setAuditSettings('t-1', change)).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
        routes({ 'PUT /teams/t-1/audit/settings': {} });
        await teams.setAuditSettings('t-1', { retentionDays: 30 });
        await teams.setAuditSettings('t-1', { retentionDays: 3650 });
        expect(mockReq).toHaveBeenCalledTimes(2);
    });
});

describe('subteams', () => {
    const SUBTEAM = {
        uid: 's-1',
        name: 'Design',
        managedBy: 'team',
        description: null,
        memberCount: 2,
        version: 3,
        createdAt: 1000,
        updatedAt: 2000,
    };
    const refusal = code => () => {
        throw Object.assign(new Error(code), { code });
    };

    it('lists subteams, keeping only the known fields', async () => {
        routes({ 'GET /teams/t-1/subteams': { items: [{ ...SUBTEAM, extra: 'dropped' }] } });
        await expect(teams.listSubteams('t-1')).resolves.toEqual([SUBTEAM]);
        expect(call().query).toMatchObject({ cursor: null });
    });

    it('keeps externalId where the server sent it, null included', async () => {
        routes({ 'GET /teams/t-1/subteams': { items: [
            { ...SUBTEAM, externalId: 'grp-1' },
            { ...SUBTEAM, uid: 's-2', externalId: null },
            { ...SUBTEAM, uid: 's-3' },
        ] } });
        const [a, b, c] = await teams.listSubteams('t-1');
        expect(a.externalId).toBe('grp-1');
        expect(b.externalId).toBeNull();
        expect('externalId' in c).toBe(false);
    });

    it('sends the filters under their query names with every page', async () => {
        routes({
            'GET /teams/t-1/subteams': ({ query }) => (query.cursor === 'c-2'
                ? { items: [{ ...SUBTEAM, uid: 's-2' }] }
                : { items: [SUBTEAM], cursor: 'c-2' }),
        });
        const result = await teams.listSubteams('t-1', { userUuid: 'u-1', name: 'design', externalId: 'grp-1' });
        expect(result.map(s => s.uid)).toEqual(['s-1', 's-2']);
        for ( const [, , , { query }] of mockReq.mock.calls )
            expect(query).toMatchObject({ member: 'u-1', name: 'design', externalId: 'grp-1' });
        expect('userUuid' in call().query).toBe(false);
    });

    it('returns the page envelope with a cursor or a total', async () => {
        routes({ 'GET /teams/t-1/subteams': { items: [SUBTEAM], cursor: 'c-2', total: 7 } });
        await expect(teams.listSubteams('t-1', { includeTotal: true, limit: 1 }))
            .resolves.toEqual({ items: [SUBTEAM], cursor: 'c-2', total: 7 });
        expect(call().query).toEqual({ limit: 1, search: undefined, includeTotal: true });
    });

    it('streams pages under `stream: true`', async () => {
        routes({ 'GET /teams/t-1/subteams': { items: [SUBTEAM] } });
        const seen = [];
        for await ( const page of teams.listSubteams('t-1', { stream: true, name: 'x' }) ) seen.push(page.items);
        expect(seen).toEqual([[SUBTEAM]]);
        expect(call().query.name).toBe('x');
    });

    it('sends a name prefix as namePrefix', async () => {
        routes({ 'GET /teams/t-1/subteams': { items: [SUBTEAM] } });
        await teams.listSubteams('t-1', { namePrefix: 'Des' });
        expect(call().query).toMatchObject({ namePrefix: 'Des' });
        expect('name' in call().query).toBe(false);
    });

    it('refuses a bad filter, an offset or a blank team without making a request', () => {
        for ( const options of [{ userUuid: '' }, { name: 5 }, { namePrefix: '' }, { name: 'a', namePrefix: 'a' }, { externalId: null }, { offset: 1 }] )
            expect(() => teams.listSubteams('t-1', options)).toThrow(expect.objectContaining({ code: 'invalid_request' }));
        expect(() => teams.listSubteams('')).toThrow(expect.objectContaining({ code: 'invalid_request' }));
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('gets one subteam, encoding both uids', async () => {
        routes({ 'GET /teams/t%2F1/subteams/s%2F1': SUBTEAM });
        await expect(teams.getSubteam('t/1', 's/1')).resolves.toEqual(SUBTEAM);
        expect(call().method).toBe('GET');
    });

    it('passes the not-found through', async () => {
        routes({ 'GET /teams/t-1/subteams/s-1': refusal('subteam_not_found') });
        await expect(teams.getSubteam('t-1', 's-1')).rejects.toMatchObject({ code: 'subteam_not_found' });
    });

    it.each(['', '..', undefined])('refuses the subteam uid %j without making a request', async (subteamUid) => {
        await expect(teams.getSubteam('t-1', subteamUid)).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(teams.deleteSubteam('t-1', subteamUid)).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('creates a subteam, sending only name and description', async () => {
        routes({ 'POST /teams/t-1/subteams': { ...SUBTEAM, description: 'Makers' } });
        await expect(teams.createSubteam('t-1', { name: 'Design', description: 'Makers', externalId: 'x' }))
            .resolves.toEqual({ ...SUBTEAM, description: 'Makers' });
        expect(call().body).toEqual({ name: 'Design', description: 'Makers' });
        await teams.createSubteam('t-1', { name: 'Design' });
        expect(call(1).body).toEqual({ name: 'Design' });
    });

    it('passes the team limit through', async () => {
        routes({ 'POST /teams/t-1/subteams': refusal('subteam_limit_reached') });
        await expect(teams.createSubteam('t-1', { name: 'Design' })).rejects.toMatchObject({ code: 'subteam_limit_reached' });
    });

    it.each([undefined, null, 'Design', {}, { name: '  ' }, { name: 'D', description: 5 }])(
        'refuses to create from %j without making a request',
        async (options) => {
            await expect(teams.createSubteam('t-1', options)).rejects.toMatchObject({ code: 'invalid_request' });
            expect(mockReq).not.toHaveBeenCalled();
        },
    );

    it('renames a subteam and clears its description with PATCH', async () => {
        routes({ 'PATCH /teams/t-1/subteams/s-1': ({ body }) => ({ ...SUBTEAM, ...body }) });
        await expect(teams.updateSubteam('t-1', 's-1', { name: 'Ops' })).resolves.toMatchObject({ name: 'Ops' });
        await expect(teams.updateSubteam('t-1', 's-1', { description: null })).resolves.toMatchObject({ description: null });
        expect([call(0).body, call(1).body]).toEqual([{ name: 'Ops' }, { description: null }]);
    });

    it('passes the directory refusal through', async () => {
        routes({
            'PATCH /teams/t-1/subteams/s-1': refusal('subteam_managed_by_directory'),
            'DELETE /teams/t-1/subteams/s-1': refusal('subteam_managed_by_directory'),
            'PUT /teams/t-1/subteams/s-1/members/u-1': refusal('subteam_managed_by_directory'),
            'POST /teams/t-1/subteams/s-1/members/batch': refusal('subteam_managed_by_directory'),
        });
        const code = 'subteam_managed_by_directory';
        await expect(teams.updateSubteam('t-1', 's-1', { name: 'Ops' })).rejects.toMatchObject({ code });
        await expect(teams.deleteSubteam('t-1', 's-1')).rejects.toMatchObject({ code });
        await expect(teams.addSubteamMember('t-1', 's-1', 'u-1')).rejects.toMatchObject({ code });
        await expect(teams.changeSubteamMembers('t-1', 's-1', { add: ['u-1'] })).rejects.toMatchObject({ code });
    });

    it.each([{}, { name: '' }, { description: 1 }, null])('refuses the update %j without making a request', async (attributes) => {
        await expect(teams.updateSubteam('t-1', 's-1', attributes)).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('deletes a subteam', async () => {
        routes({ 'DELETE /teams/t-1/subteams/s-1': { success: true } });
        await expect(teams.deleteSubteam('t-1', 's-1')).resolves.toBeUndefined();
    });

    it('passes a subteam admin role on members and a member role on subteams', async () => {
        routes({
            'GET /teams/t-1/subteams/s-1/members': { items: [
                { uuid: 'u-1', username: 'ann', addedAt: 5, role: 'admin', teamRole: 'member' },
                { uuid: 'u-2', username: 'bob', addedAt: 6, role: null, teamRole: 'owner' },
                { uuid: 'u-3', username: 'cy', addedAt: 7 },
            ] },
            'GET /teams/t-1/subteams': { items: [{ ...SUBTEAM, memberRole: 'admin' }, SUBTEAM] },
        });
        const members = await teams.listSubteamMembers('t-1', 's-1');
        expect(members.map(m => m.role)).toEqual(['admin', null, undefined]);
        expect(members.map(m => m.teamRole)).toEqual(['member', 'owner', undefined]);
        expect('teamRole' in members[2]).toBe(false);
        const [mine, other] = await teams.listSubteams('t-1', { userUuid: 'u-1' });
        expect(mine.memberRole).toBe('admin');
        expect('memberRole' in other).toBe(false);
    });

    it('sets and clears a subteam member`s admin role', async () => {
        routes({ 'PATCH /teams/t-1/subteams/s-1/members/u-1': ({ body }) => ({ userUuid: 'u-1', role: body.role }) });
        await expect(teams.setSubteamMemberRole('t-1', 's-1', 'u-1', 'admin'))
            .resolves.toEqual({ userUuid: 'u-1', role: 'admin' });
        await expect(teams.setSubteamMemberRole('t-1', 's-1', 'u-1', null))
            .resolves.toEqual({ userUuid: 'u-1', role: null });
        expect(call(0).body).toEqual({ role: 'admin' });
        expect(call(1).body).toEqual({ role: null });
    });

    it.each(['not_a_subteam_member', 'subteams_unavailable', 'not_a_team_admin'])('passes the %s refusal of a role change through', async (code) => {
        routes({ 'PATCH /teams/t-1/subteams/s-1/members/u-1': refusal(code) });
        await expect(teams.setSubteamMemberRole('t-1', 's-1', 'u-1', 'admin')).rejects.toMatchObject({ code });
    });

    it.each([
        ['t-1', 's-1', '', 'admin'],
        ['t-1', '', 'u-1', 'admin'],
        ['', 's-1', 'u-1', 'admin'],
        ['t-1', 's-1', 'u-1', 'owner'],
        ['t-1', 's-1', 'u-1', undefined],
        ['t-1', 's-1', 'u-1', 'member'],
    ])('refuses the role change %j without making a request', async (...args) => {
        await expect(teams.setSubteamMemberRole(...args)).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('lists the candidates for a subteam', async () => {
        routes({ 'GET /teams/t-1/subteams/s-1/candidates': { items: [
            { uuid: 'u-1', username: 'ann', role: 'admin', inSubteam: true, extra: 1 },
            { uuid: 'u-2', username: 'bob', role: 'member', inSubteam: false },
        ], cursor: 'c-2', total: 9 } });
        await expect(teams.listSubteamCandidates('t-1', 's-1', { cursor: null, includeTotal: true, search: 'b', limit: 2 }))
            .resolves.toEqual({
                cursor: 'c-2',
                total: 9,
                items: [
                    { uuid: 'u-1', username: 'ann', role: 'admin', inSubteam: true },
                    { uuid: 'u-2', username: 'bob', role: 'member', inSubteam: false },
                ],
            });
        expect(call().query).toEqual({ limit: 2, search: 'b', cursor: null, includeTotal: true });
    });

    it('follows the cursor for a plain candidate list', async () => {
        routes({
            'GET /teams/t-1/subteams/s-1/candidates': ({ query }) => (query.cursor
                ? { items: [{ uuid: 'u-2', username: 'bob', role: 'member', inSubteam: false }] }
                : { items: [{ uuid: 'u-1', username: 'ann', role: 'owner', inSubteam: true }], cursor: 'c-2' }),
        });
        const candidates = await teams.listSubteamCandidates('t-1', 's-1');
        expect(candidates.map(c => c.username)).toEqual(['ann', 'bob']);
        expect(mockReq).toHaveBeenCalledTimes(2);
    });

    it('streams candidate pages', async () => {
        routes({ 'GET /teams/t-1/subteams/s-1/candidates': { items: [{ uuid: 'u-1', username: 'ann', role: 'member', inSubteam: false }] } });
        const seen = [];
        for await ( const page of teams.listSubteamCandidates('t-1', 's-1', { stream: true, search: 'a' }) ) seen.push(page.items);
        expect(seen).toEqual([[{ uuid: 'u-1', username: 'ann', role: 'member', inSubteam: false }]]);
        expect(call().query.search).toBe('a');
    });

    it('refuses an offset or a blank subteam for candidates without making a request', () => {
        expect(() => teams.listSubteamCandidates('t-1', 's-1', { offset: 1 })).toThrow(/offset/);
        expect(() => teams.listSubteamCandidates('t-1', '')).toThrow(expect.objectContaining({ code: 'invalid_request' }));
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('lists members, with the manager-only fields where sent', async () => {
        routes({ 'GET /teams/t-1/subteams/s-1/members': { items: [
            { uuid: 'u-1', username: 'ann', addedAt: 5, disabled: false, passwordPending: true },
            { uuid: 'u-2', username: 'bob', addedAt: 6, extra: 1 },
        ], cursor: 'c-2' } });
        await expect(teams.listSubteamMembers('t-1', 's-1', { cursor: null })).resolves.toEqual({
            cursor: 'c-2',
            items: [
                { uuid: 'u-1', username: 'ann', addedAt: 5, disabled: false, passwordPending: true },
                { uuid: 'u-2', username: 'bob', addedAt: 6 },
            ],
        });
    });

    it('follows the cursor for a plain member list', async () => {
        routes({
            'GET /teams/t-1/subteams/s-1/members': ({ query }) => (query.cursor
                ? { items: [{ uuid: 'u-2', username: 'bob', addedAt: 6 }] }
                : { items: [{ uuid: 'u-1', username: 'ann', addedAt: 5 }], cursor: 'c-2' }),
        });
        const members = await teams.listSubteamMembers('t-1', 's-1');
        expect(members.map(m => m.username)).toEqual(['ann', 'bob']);
        expect(mockReq).toHaveBeenCalledTimes(2);
    });

    it('refuses an offset or a blank subteam for members without making a request', () => {
        expect(() => teams.listSubteamMembers('t-1', 's-1', { offset: 1 })).toThrow(/offset/);
        expect(() => teams.listSubteamMembers('t-1', '')).toThrow(expect.objectContaining({ code: 'invalid_request' }));
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('adds and removes one account', async () => {
        routes({
            'PUT /teams/t-1/subteams/s-1/members/u-1': { userUuid: 'u-1', op: 'add', status: 'added' },
            'DELETE /teams/t-1/subteams/s-1/members/u-1': { userUuid: 'u-1', op: 'remove', status: 'not_member' },
        });
        await expect(teams.addSubteamMember('t-1', 's-1', 'u-1'))
            .resolves.toEqual({ userUuid: 'u-1', op: 'add', status: 'added' });
        await expect(teams.removeSubteamMember('t-1', 's-1', 'u-1'))
            .resolves.toEqual({ userUuid: 'u-1', op: 'remove', status: 'not_member' });
        expect(call(0).body).toBeUndefined();
    });

    it.each(['not_a_team_member', 'subteam_limit_reached'])('passes the %s refusal of one account through', async (code) => {
        routes({ 'PUT /teams/t-1/subteams/s-1/members/u-1': refusal(code) });
        await expect(teams.addSubteamMember('t-1', 's-1', 'u-1')).rejects.toMatchObject({ code });
    });

    it('refuses a blank account without making a request', async () => {
        await expect(teams.addSubteamMember('t-1', 's-1', '')).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(teams.removeSubteamMember('t-1', 's-1', ' ')).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('changes many accounts and resolves a result for each', async () => {
        const results = [
            { userUuid: 'u-1', op: 'add', status: 'added' },
            { userUuid: 'u-2', op: 'add', status: 'refused', code: 'subteam_limit_reached', limit: 100 },
            { userUuid: 'u-3', op: 'remove', status: 'removed' },
        ];
        routes({ 'POST /teams/t-1/subteams/s-1/members/batch': { results } });
        await expect(teams.changeSubteamMembers('t-1', 's-1', { add: ['u-1', 'u-2'], remove: ['u-3'] }))
            .resolves.toEqual(results);
        expect(call().body).toEqual({ add: ['u-1', 'u-2'], remove: ['u-3'] });
    });

    it('sends only the side that was given', async () => {
        routes({ 'POST /teams/t-1/subteams/s-1/members/batch': { results: [] } });
        await teams.changeSubteamMembers('t-1', 's-1', { remove: ['u-3'] });
        expect(call().body).toEqual({ remove: ['u-3'] });
    });

    it('takes 100 accounts in a call', async () => {
        routes({ 'POST /teams/t-1/subteams/s-1/members/batch': { results: [] } });
        const uuids = Array.from({ length: 100 }, (_, i) => `u-${i}`);
        await teams.changeSubteamMembers('t-1', 's-1', { add: uuids.slice(0, 60), remove: uuids.slice(60) });
        expect(mockReq).toHaveBeenCalledTimes(1);
    });

    it.each([
        undefined,
        ['u-1'],
        {},
        { add: [] },
        { add: 'u-1' },
        { add: [''] },
        { remove: [1] },
        { add: ['u-1'], remove: ['u-1'] },
        { add: Array.from({ length: 101 }, (_, i) => `u-${i}`) },
    ])('refuses the change %j without making a request', async (change) => {
        await expect(teams.changeSubteamMembers('t-1', 's-1', change)).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('reads, sets and clears a subteam`s settings', async () => {
        const layer = { scope: 'subteam', scopeId: 's-1', username: null, policy: { ai: false }, updatedAt: 9 };
        routes({
            'GET /teams/t-1/subteams/s-1/policies': { ...layer, apps: [] },
            'PUT /teams/t-1/subteams/s-1/policies': layer,
            'DELETE /teams/t-1/subteams/s-1/policies': { ...layer, policy: {}, updatedAt: null },
        });
        await expect(teams.getSubteamPolicy('t-1', 's-1')).resolves.toEqual({ ...layer, apps: [] });
        await expect(teams.setPolicy('t-1', { subteamUid: 's-1' }, { ai: false }, { ifUpdatedAt: null }))
            .resolves.toEqual(layer);
        await expect(teams.clearPolicy('t-1', { subteamUid: 's-1' }, { ifUpdatedAt: 9 })).resolves.toBeUndefined();
        expect(call(1).body).toEqual({ policy: { ai: false }, ifUpdatedAt: null });
        expect(call(2).body).toEqual({ ifUpdatedAt: 9 });
    });

    it('passes the fields that say who set a layer and what the team allows', async () => {
        const layer = { scope: 'subteam', scopeId: 's-1', username: null, policy: { ai: false }, updatedAt: 9 };
        const extra = { setBySubteamAdmin: true, managerKeys: ['apps'], teamAllows: { ai: true } };
        const own = { scope: 'user', scopeId: 'u-1', username: 'ann', policy: {}, updatedAt: 1, setByOwner: true, locked: true };
        routes({
            'GET /teams/t-1/subteams/s-1/policies': { ...layer, ...extra, apps: [] },
            'GET /teams/t-1/policies': { items: [own], apps: [] },
        });
        await expect(teams.getSubteamPolicy('t-1', 's-1')).resolves.toEqual({ ...layer, ...extra, apps: [] });
        await expect(teams.listPolicies('t-1', { cursor: null })).resolves.toMatchObject({ items: [own] });
    });

    it.each(['team_policy_exceeds_team', 'team_policy_locked', 'team_policy_set_by_manager'])('passes the %s refusal of a policy change through', async (code) => {
        routes({
            'PUT /teams/t-1/subteams/s-1/policies': refusal(code),
            'PUT /teams/t-1/policies/user/u-1': refusal(code),
        });
        await expect(teams.setPolicy('t-1', { subteamUid: 's-1' }, { ai: true })).rejects.toMatchObject({ code });
        await expect(teams.setPolicy('t-1', { userUuid: 'u-1' }, { ai: true })).rejects.toMatchObject({ code });
    });

    it('refuses a blank subteam for settings without making a request', async () => {
        await expect(teams.getSubteamPolicy('t-1', '')).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(teams.setPolicy('t-1', { subteamUid: '' }, {})).rejects.toMatchObject({ code: 'invalid_request' });
        expect(mockReq).not.toHaveBeenCalled();
    });
});

describe('binding', () => {
    it('keeps `this` when a method is destructured off the module', async () => {
        routes({ 'GET /teams': { items: [TEAM_ROW] }, 'POST /teams': TEAM_ROW });
        const { create, list } = teams;
        await expect(create({ name: 'Acme' })).resolves.toEqual(TEAM);
        await expect(list()).resolves.toEqual([TEAM]);
    });
});
