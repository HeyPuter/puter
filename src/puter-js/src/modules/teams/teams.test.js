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

describe('binding', () => {
    it('keeps `this` when a method is destructured off the module', async () => {
        routes({ 'GET /teams': { items: [TEAM_ROW] }, 'POST /teams': TEAM_ROW });
        const { create, list } = teams;
        await expect(create({ name: 'Acme' })).resolves.toEqual(TEAM);
        await expect(list()).resolves.toEqual([TEAM]);
    });
});
