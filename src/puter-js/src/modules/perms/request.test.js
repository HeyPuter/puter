import { beforeEach, describe, expect, it, vi } from 'vitest';

// Both routes these reach go through the shared helper, so mocking it needs no server.
const mockReq = vi.fn();
vi.mock('./lib/req.js', () => ({ req: (...args) => mockReq(...args) }));

const { check, request } = await import('./request.js');
const { Access } = await import('./constants.js');

const CHECK_ROUTE = '/auth/check-permissions';
const ROOT_DIR_ROUTE = '/auth/request-app-root-dir';

const WHOAMI = { username: 'alice', uuid: 'u-1' };
const SELF_UID = 'app-00000000-0000-4000-8000-000000000001';

const denied = async () => {
    throw new Error('no access');
};

/**
 * Answer the mocked helper by route, so a test says what is held and what the
 * app-root-dir route replies without depending on the order they are asked in.
 * An app-root-dir reply queue runs out into a refusal, which is that route's
 * answer for anything but the app itself.
 */
const routes = ({ held = {}, rootDir = [] } = {}) => {
    const pending = [...rootDir];
    mockReq.mockImplementation(async (_puter, route) => {
        if (route === CHECK_ROUTE) return { permissions: held };
        if (route === ROOT_DIR_ROUTE) {
            return pending.length
                ? pending.shift()
                : { error: true, code: 'forbidden' };
        }
        throw new Error(`unexpected route: ${route}`);
    });
};

/**
 * The real `request`/`check`, with the environment they reach through stubbed.
 * The desktop grants what was asked, or `picked` when the user picked a team.
 */
const makeModule = ({
    whoami = WHOAMI,
    requestPermission = () => false,
    picked,
    stat = denied,
    appsGet = async () => ({ uid: 'app-target' }),
    desktopAnswersPush = false,
} = {}) => {
    const ui = {
        requestPermission: vi.fn(requestPermission),
        desktopAnswersPush_: () => desktopAnswersPush,
    };
    ui.requestPermissionGrant_ = async (options) => {
        if (!(await ui.requestPermission(options))) return null;
        return picked ?? options.permissions ?? [options.permission];
    };
    return {
        puter: {
            APIOrigin: 'https://api.test',
            appID: SELF_UID,
            auth: { whoami: vi.fn(async () => ({ ...whoami })) },
            ui,
            fs: { stat: vi.fn(stat) },
            apps: { get: vi.fn(appsGet) },
        },
        request,
        check,
    };
};

/** The calls the mocked helper made to one route. */
const callsTo = (route) =>
    mockReq.mock.calls.filter((call) => call[1] === route);

beforeEach(() => {
    mockReq.mockReset();
    routes();
});

describe('perms request(resource, details)', () => {
    // -- Folders --

    it('asks for the folder permission and resolves to its path', async () => {
        const mod = makeModule({ requestPermission: () => true });

        const path = await request.call(mod, 'folder', {
            name: 'Documents',
            access: 'write',
        });

        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'fs:/alice/Documents:write',
        });
        expect(path).toBe('/alice/Documents');
    });

    it('defaults folder access to read, and skips the prompt when readable', async () => {
        const mod = makeModule({ stat: async () => ({ id: 1 }) });

        const path = await request.call(mod, 'folder', { name: 'Documents' });

        expect(path).toBe('/alice/Documents');
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
        // Statting answered it, so the permission read was never needed.
        expect(callsTo(CHECK_ROUTE)).toHaveLength(0);
    });

    it('resolves undefined when a folder request is denied', async () => {
        const mod = makeModule({ requestPermission: () => false });
        expect(
            await request.call(mod, 'folder', {
                name: 'Videos',
                access: 'write',
            }),
        ).toBeUndefined();
    });

    // -- Files and folders by path or uid --

    it('asks for one file or folder by path, expanding `~` to the home folder', async () => {
        const mod = makeModule({ requestPermission: () => true });

        expect(await request.call(mod, 'fs', {
            path: '~/Documents/notes.txt',
            access: 'write',
        })).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'fs:/alice/Documents/notes.txt:write',
        });

        await request.call(mod, 'fs', { path: '/alice//Projects/./a/' });
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'fs:/alice/Projects/a:read',
        });

        await request.call(mod, 'fs', { path: '~' });
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'fs:/alice:read',
        });
    });

    it('asks for one file or folder by uid', async () => {
        const mod = makeModule({ requestPermission: () => true });
        const uid = 'b3c1d2e4-5f6a-4b7c-8d9e-0f1a2b3c4d5e';

        await request.call(mod, 'fs', { uid, access: 'read' });
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: `fs:${uid}:read`,
        });
    });

    it('asks to make links in a folder, for `fs` alone', async () => {
        const mod = makeModule({ requestPermission: () => true });

        expect(await request.call(mod, 'fs', {
            path: '~/Photos',
            access: Access.LINK,
            create: 'dir',
        })).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'fs:/alice/Photos:link',
            create: 'dir',
        });
        for ( const [resource, details] of [
            ['folder', { name: 'Pictures' }],
            ['apps', {}],
        ] ) {
            await expect(request.call(mod, resource, { ...details, access: Access.LINK }))
                .rejects.toMatchObject({ code: 'invalid_argument' });
        }
    });

    it('escapes a colon in a path so the server splits it back', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await request.call(mod, 'fs', { path: '/alice/a:b\\c.txt' });
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'fs:/alice/a\\Cb\\\\c.txt:read',
        });
    });

    it('forwards `create` from an fs request', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await request.call(mod, 'fs', { path: '~/.mail', access: 'write', create: 'dir' });
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'fs:/alice/.mail:write',
            create: 'dir',
        });
    });

    it.each([
        [{}, /pass `path` or `uid`/],
        [{ path: '/a', uid: 'b3c1d2e4-5f6a-4b7c-8d9e-0f1a2b3c4d5e' }, /not both/],
        [{ path: 'relative/file.txt' }, /must start with/],
        [{ path: '~alice/file.txt' }, /must start with/],
        [{ uid: 'not-a-uid' }, /uid of a file or folder/],
        // Version 0, and a variant outside RFC 4122: the server reads neither as a uid.
        [{ uid: 'b3c1d2e4-5f6a-0b7c-8d9e-0f1a2b3c4d5e' }, /uid of a file or folder/],
        [{ uid: 'b3c1d2e4-5f6a-4b7c-0d9e-0f1a2b3c4d5e' }, /uid of a file or folder/],
        [{ path: '/a', access: 'delete' }, /access must be/],
        [{ path: '/a', create: 'yes' }, /create/],
        [{ path: '/a', acess: 'write' }, /unknown field: acess/],
    ])('rejects fs details %o', async (details, message) => {
        const mod = makeModule();
        await expect(request.call(mod, 'fs', details)).rejects.toMatchObject({
            code: 'invalid_argument',
            message: expect.stringMatching(message),
        });
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    // -- Background events, share delegation --

    it('asks to run in the background', async () => {
        const mod = makeModule({ requestPermission: () => true });

        expect(await request.call(mod, 'backgroundEvents')).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'events:background',
        });
        await expect(
            request.call(mod, 'backgroundEvents', { access: 'write' }),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
    });

    it('asks to send pushes, alone or behind one prompt with background events', async () => {
        const mod = makeModule({ requestPermission: () => true });

        expect(await request.call(mod, 'pushNotifications')).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'notifications:push',
        });

        expect(await request.call(mod, [
            { resource: 'backgroundEvents' },
            { resource: 'pushNotifications' },
        ])).toEqual([true, true]);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledTimes(2);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permissions: ['events:background', 'notifications:push'],
        });

        await expect(
            request.call(mod, 'pushNotifications', { access: 'write' }),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
    });

    it('checks pushNotifications against the same permission string, without prompting', async () => {
        routes({ held: { 'notifications:push': true } });
        const mod = makeModule();

        expect(await check.call(mod, 'pushNotifications')).toBe(true);
        expect(mockReq).toHaveBeenLastCalledWith(mod.puter, CHECK_ROUTE, {
            permissions: ['notifications:push'],
        });
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('leaves a held push grant to a desktop that answers push itself', async () => {
        routes({ held: { 'notifications:push': true } });
        const mod = makeModule({ desktopAnswersPush: true, requestPermission: () => true });

        expect(await request.call(mod, 'pushNotifications')).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'notifications:push',
        });
        expect(await request.call(mod, 'notifications:push')).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledTimes(2);
        expect(await check.call(mod, 'pushNotifications')).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledTimes(2);
    });

    it('settles a held push grant without a prompt on a website, or in a desktop that doesn`t answer push', async () => {
        routes({ held: { 'notifications:push': true } });
        const mod = makeModule();

        expect(await request.call(mod, 'pushNotifications')).toBe(true);
        expect(await request.call(mod, 'notifications:push')).toBe(true);
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('asks only for what is missing beside a held push grant, unless the desktop answers push', async () => {
        routes({ held: { 'notifications:push': true } });
        const batch = [{ resource: 'pushNotifications' }, { resource: 'backgroundEvents' }];

        const mod = makeModule({ requestPermission: () => false });
        expect(await request.call(mod, batch)).toEqual([true, false]);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'events:background',
        });

        const inDesktop = makeModule({ desktopAnswersPush: true, requestPermission: () => true });
        expect(await request.call(inDesktop, batch)).toEqual([true, true]);
        expect(inDesktop.puter.ui.requestPermission).toHaveBeenCalledWith({
            permissions: ['notifications:push', 'events:background'],
        });
    });

    it('asks to share a region of the app\'s own data, named by its prefix', async () => {
        const mod = makeModule({
            requestPermission: () => true,
            whoami: { ...WHOAMI, app_name: SELF_UID },
        });

        expect(await request.call(mod, 'kvShare', { prefix: 'workspace:abc:', access: 'write' })).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: `manage:kv-share-write:u-1:${SELF_UID}:workspace:abc`,
        });

        await request.call(mod, 'kvShare', { prefix: 'rooms', access: 'watch' });
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: `manage:kv-share:u-1:${SELF_UID}:rooms`,
        });
    });

    it('asks for the level `puter.kv.share()` creates when no access is given', async () => {
        const mod = makeModule({
            requestPermission: () => true,
            whoami: { ...WHOAMI, app_name: SELF_UID },
        });

        expect(await request.call(mod, 'kvShare', { prefix: 'rooms:abc:' })).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: `manage:kv-share-read:u-1:${SELF_UID}:rooms:abc`,
        });
    });

    it.each([
        ['read', 'kv-share-read'],
        ['write', 'kv-share-write'],
    ])('asks to share a region at the %s level', async (access, root) => {
        const mod = makeModule({
            requestPermission: () => true,
            whoami: { ...WHOAMI, app_name: SELF_UID },
        });

        expect(await request.call(mod, 'kvShare', { prefix: 'rooms:abc:', access })).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: `manage:${root}:u-1:${SELF_UID}:rooms:abc`,
        });
    });

    it.each([
        [{}, /prefix/],
        [{ prefix: '' }, /not all of it/],
        [{ prefix: ':' }, /empty key segment/],
        [{ prefix: 'a::b' }, /empty key segment/],
        [{ prefix: 'rooms:*' }, /not a pattern/],
        [{ prefix: 'a\\b' }, /backslash/],
        [{ prefix: 'Rooms:abc' }, /lowercase letters/],
        [{ prefix: 'rooms:café' }, /lowercase letters/],
        [{ prefix: 'rooms:a b' }, /lowercase letters/],
        [{ prefix: 'a'.repeat(256), access: 'read' }, /at most \d+ characters for this app with `read` access/],
        [{ prefix: 'rooms', access: 'delete' }, /access must be one of: watch, read, write/],
        [{ prefix: 'rooms', access: 'toString' }, /access must be one of/],
        [{ prefix: 'rooms', app: 'other' }, /unknown field: app/],
    ])('rejects kvShare details %o', async (details, message) => {
        const mod = makeModule();
        await expect(request.call(mod, 'kvShare', details)).rejects.toMatchObject({
            code: 'invalid_argument',
            message: expect.stringMatching(message),
        });
    });

    it.each([
        ['watch', 'kv-share'],
        ['read', 'kv-share-read'],
        ['write', 'kv-share-write'],
    ])('refuses a %s prefix whose consent the server could not store', async (access, root) => {
        const mod = makeModule({
            requestPermission: () => true,
            whoami: { ...WHOAMI, app_name: SELF_UID },
        });
        // The column the consent is stored in holds 255 characters.
        const room = 255 - `manage:${root}:u-1:${SELF_UID}:`.length;
        const fits = `${'a'.repeat(room - 2)}:b`;
        expect(await request.call(mod, 'kvShare', { prefix: `${fits}:`, access })).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: `manage:${root}:u-1:${SELF_UID}:${fits}`,
        });
        await expect(
            request.call(mod, 'kvShare', { prefix: `${fits}b`, access }),
        ).rejects.toMatchObject({
            code: 'invalid_argument',
            message: `\`prefix\` may be at most ${room} characters for this app with \`${access}\` access`,
        });
    });

    it('refuses a share delegation outside an app', async () => {
        const mod = makeModule();
        mod.puter.appID = undefined;
        await expect(
            request.call(mod, 'kvShare', { prefix: 'rooms' }),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
    });

    // -- Apps, subdomains, email --

    it('asks for apps and subdomains at the requested access level', async () => {
        const mod = makeModule({ requestPermission: () => true });

        expect(await request.call(mod, 'apps')).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'apps-of-user:u-1:read',
        });

        await request.call(mod, 'apps', { access: 'write' });
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'apps-of-user:u-1:write',
        });

        await request.call(mod, 'subdomains', { access: 'write' });
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'subdomains-of-user:u-1:write',
        });
    });

    // -- Team members --

    it('asks to manage one team`s members, by its uid, and resolves to it', async () => {
        const team = '4e8a1c2b-3d5f-4a6b-9c7d-8e9f0a1b2c3d';
        const mod = makeModule({ requestPermission: () => true });

        expect(await request.call(mod, 'teamMembers', { team })).toBe(team);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: `team-members:${team}:manage`,
        });

        mockReq.mockClear();
        await check.call(mod, [{ resource: 'teamMembers', team }]);
        expect(mockReq).toHaveBeenLastCalledWith(mod.puter, CHECK_ROUTE, {
            permissions: [`team-members:${team}:manage`],
        });
    });

    it('resolves to the team it asked about when the caller changes its options while pending', async () => {
        const team = '4e8a1c2b-3d5f-4a6b-9c7d-8e9f0a1b2c3d';
        const other = '0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f';
        let approve;
        const mod = makeModule({
            requestPermission: () => new Promise((resolve) => {
                approve = resolve;
            }),
        });
        const options = { team };

        const pending = request.call(mod, 'teamMembers', options);
        await vi.waitFor(() => expect(approve).toBeTypeOf('function'));
        options.team = other;
        approve(true);

        expect(await pending).toBe(team);
    });

    it('resolves undefined when the user denies a named team', async () => {
        const team = '4e8a1c2b-3d5f-4a6b-9c7d-8e9f0a1b2c3d';
        const mod = makeModule();
        expect(await request.call(mod, 'teamMembers', { team })).toBeUndefined();
    });

    it('lets the user pick the team when none is named, and resolves to it', async () => {
        const team = '4e8a1c2b-3d5f-4a6b-9c7d-8e9f0a1b2c3d';
        for ( const details of [undefined, {}] ) {
            const mod = makeModule({
                requestPermission: () => true,
                picked: [`team-members:${team}:manage`],
            });
            mockReq.mockClear();

            expect(await request.call(mod, 'teamMembers', details)).toBe(team);
            expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
                permission: 'team-members:pick:manage',
            });
            // Nothing to check before asking: only the user knows the team.
            expect(callsTo(CHECK_ROUTE)).toHaveLength(0);
        }
    });

    it('resolves undefined when the user denies the pick', async () => {
        const mod = makeModule();
        expect(await request.call(mod, 'teamMembers')).toBeUndefined();
    });

    it('lets the user pick a team inside a batch, keeping the pick out of the check', async () => {
        const team = '4e8a1c2b-3d5f-4a6b-9c7d-8e9f0a1b2c3d';
        const mod = makeModule({
            requestPermission: () => true,
            picked: ['events:background', `team-members:${team}:manage`],
        });

        expect(await request.call(mod, [
            { resource: 'backgroundEvents' },
            { resource: 'teamMembers' },
        ])).toEqual([true, team]);
        expect(callsTo(CHECK_ROUTE)[0][2]).toEqual({ permissions: ['events:background'] });
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permissions: ['events:background', 'team-members:pick:manage'],
        });
    });

    it('rejects a pick beside a named team, and a check without a team', async () => {
        const team = '4e8a1c2b-3d5f-4a6b-9c7d-8e9f0a1b2c3d';
        const mod = makeModule({ requestPermission: () => true });
        for ( const batch of [
            [{ resource: 'teamMembers' }, { resource: 'teamMembers', team }],
            [
                { resource: 'teamMembers' },
                { resource: 'permission', permission: `team-members:${team}:manage` },
            ],
        ] ) {
            await expect(request.call(mod, batch)).rejects.toMatchObject({
                code: 'invalid_argument',
            });
        }
        await expect(check.call(mod, 'teamMembers')).rejects.toMatchObject({
            code: 'invalid_argument',
        });
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('rejects a team that is not a lowercase uid, and unknown fields', async () => {
        const mod = makeModule({ requestPermission: () => true });
        for ( const details of [
            { team: 'my-team' },
            { team: '4E8A1C2B-3D5F-4A6B-9C7D-8E9F0A1B2C3D' },
            { team: { uid: '4e8a1c2b-3d5f-4a6b-9c7d-8e9f0a1b2c3d' } },
            { team: '4e8a1c2b-3d5f-4a6b-9c7d-8e9f0a1b2c3d', access: 'write' },
        ] ) {
            await expect(
                request.call(mod, 'teamMembers', details),
            ).rejects.toMatchObject({ code: 'invalid_argument' });
        }
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('returns the email already on file without prompting', async () => {
        const mod = makeModule({
            whoami: { ...WHOAMI, email: 'alice@example.com' },
        });

        expect(await request.call(mod, 'email')).toBe('alice@example.com');
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('prompts for the email permission when it is not held', async () => {
        const mod = makeModule({ requestPermission: () => false });

        expect(await request.call(mod, 'email')).toBeUndefined();
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'user:u-1:email:read',
        });
    });

    // -- Another app's data --

    it('asks for the target app-data permissions', async () => {
        const mod = makeModule({ requestPermission: () => true });

        expect(
            await request.call(mod, 'appData', {
                app: 'contacts',
                scopes: 'read',
            }),
        ).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permissions: [
                'app-data:app-target:fs:read',
                'app-data:app-target:kv:read',
            ],
        });
    });

    // -- An app's root directory --

    // A request is going to claim the directory either way, so the claim is
    // the check: one round trip, the same as the shipped method makes.
    it('claims the app root dir in one call at the requested access', async () => {
        routes({ rootDir: [{ path: '/root' }] });
        const mod = makeModule();

        const result = await request.call(mod, 'appRootDir', {
            app: 'app-1',
            access: 'write',
        });

        expect(result).toEqual({ path: '/root' });
        expect(callsTo(ROOT_DIR_ROUTE).map((call) => call[2])).toEqual([
            { app_uid: 'app-1', access: 'write' },
        ]);
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
        // `app-root-dir:…` never resolves in a permission scan, so nothing pools it.
        expect(callsTo(CHECK_ROUTE)).toHaveLength(0);
    });

    // -- Raw permission strings --

    it('asks for one raw permission under the scalar prompt shape', async () => {
        const mod = makeModule({ requestPermission: () => true });

        expect(
            await request.call(mod, 'permission', {
                permission: 'fs:/alice/x:read',
            }),
        ).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'fs:/alice/x:read',
        });
    });

    it('puts several raw permissions under one prompt, deduped', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await request.call(mod, 'permission', {
            permissions: ['a:read', 'b:read', 'a:read'],
        });

        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permissions: ['a:read', 'b:read'],
        });
    });

    // A lone string names no resource, so it is a permission string.
    it('still accepts a bare permission string', async () => {
        const mod = makeModule({ requestPermission: () => true });

        expect(await request.call(mod, 'fs:/alice:write')).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'fs:/alice:write',
        });
    });

    it('asks for push consent as a bare permission string', async () => {
        const mod = makeModule({ requestPermission: () => true });

        expect(await request.call(mod, 'notifications:push')).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'notifications:push',
        });
    });

    // A resource is looked up on an own property, so a permission string that
    // shares a name with an `Object.prototype` member is still that string.
    it('reads a permission string that collides with an Object member', async () => {
        const mod = makeModule({ requestPermission: () => true });

        for (const name of ['constructor', 'toString', 'hasOwnProperty']) {
            expect(await request.call(mod, name)).toBe(true);
            expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
                permission: name,
            });
        }
    });

    // -- Prompting only for what is missing --

    it('skips the prompt when the access is already held', async () => {
        routes({
            held: {
                'fs:/alice/Documents:write': true,
                'apps-of-user:u-1:write': true,
                'x:read': true,
            },
        });
        const mod = makeModule();

        expect(
            await request.call(mod, 'folder', {
                name: 'Documents',
                access: 'write',
            }),
        ).toBe('/alice/Documents');
        expect(await request.call(mod, 'apps', { access: 'write' })).toBe(true);
        expect(await request.call(mod, 'x:read')).toBe(true);
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    // A read that failed says nothing about what is held, and a request has
    // somewhere to fall back to: the prompt it would have raised anyway.
    it('falls through to the prompt when the permission read fails', async () => {
        mockReq.mockResolvedValue({
            error: true,
            message: 'nope',
            code: 'internal_error',
        });
        const mod = makeModule({ requestPermission: () => true });

        expect(await request.call(mod, 'apps')).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'apps-of-user:u-1:read',
        });
    });

    // -- Rejected input --

    it('rejects details passed with an unknown resource', async () => {
        const mod = makeModule();
        await expect(
            request.call(mod, 'flders', { name: 'Documents' }),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('rejects a missing folder name, an unknown access level, and non-object details', async () => {
        const mod = makeModule();
        await expect(request.call(mod, 'folder', {})).rejects.toMatchObject({
            code: 'invalid_argument',
        });
        await expect(
            request.call(mod, 'apps', { access: 'delete' }),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
        await expect(request.call(mod, 'apps', 'read')).rejects.toMatchObject({
            code: 'invalid_argument',
        });
        await expect(
            request.call(mod, 'appRootDir', { app: 42 }),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('rejects `permission` and `permissions` together', async () => {
        const mod = makeModule();
        await expect(
            request.call(mod, 'permission', {
                permission: 'a:read',
                permissions: ['b:read'],
            }),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
    });

    // -- `create` --

    it('forwards `create` to requestPermission', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await request.call(mod, 'permission', {
            permission: 'fs:/alice/.mail:write',
            create: true,
        });

        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'fs:/alice/.mail:write',
            create: true,
        });
    });

    it('rejects an invalid `create` value before any prompt', async () => {
        const mod = makeModule();
        await expect(
            request.call(mod, 'permission', {
                permission: 'a:read',
                create: 'socket',
            }),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('forwards an explicit `create: false` rather than dropping it as falsy', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await request.call(mod, 'permission', {
            permission: 'fs:/alice/.mail:write',
            create: false,
        });

        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'fs:/alice/.mail:write',
            create: false,
        });
    });

    it('sends no `create` when none was given, leaving the default to the GUI', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await request.call(mod, 'permission', {
            permission: 'fs:/alice/.mail:write',
        });

        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'fs:/alice/.mail:write',
        });
    });
});

describe('perms request([...]) batching', () => {
    // The point of a batch: one dialog for the set, not one per entry.
    it('pools every missing permission into a single prompt', async () => {
        const mod = makeModule({ requestPermission: () => true });

        const results = await request.call(mod, [
            { resource: 'folder', name: 'Documents', access: 'write' },
            { resource: 'apps' },
            { resource: 'permission', permission: 'x:read' },
        ]);

        expect(mod.puter.ui.requestPermission).toHaveBeenCalledTimes(1);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permissions: [
                'fs:/alice/Documents:write',
                'apps-of-user:u-1:read',
                'x:read',
            ],
        });
        // Each entry resolves to what its single-resource form returns.
        expect(results).toEqual(['/alice/Documents', true, true]);
    });

    // One read for the whole set, and one `whoami` behind all of it.
    it('reads what is held once for the whole batch', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await request.call(mod, [
            { resource: 'folder', name: 'Documents', access: 'write' },
            { resource: 'apps' },
            { resource: 'subdomains' },
            { resource: 'email' },
        ]);

        expect(callsTo(CHECK_ROUTE)).toHaveLength(1);
        expect(callsTo(CHECK_ROUTE)[0][2]).toEqual({
            permissions: [
                'fs:/alice/Documents:write',
                'apps-of-user:u-1:read',
                'subdomains-of-user:u-1:read',
                'user:u-1:email:read',
            ],
        });
        // Once before the prompt, once after — the grant is what puts the
        // email on `whoami`, so the copy read before it is stale.
        expect(mod.puter.auth.whoami).toHaveBeenCalledTimes(2);
    });

    it('never prompts when the whole batch is already held', async () => {
        routes({
            held: {
                'fs:/alice/Desktop:read': true,
                'subdomains-of-user:u-1:write': true,
            },
        });
        const mod = makeModule();

        const results = await request.call(mod, [
            { resource: 'folder', name: 'Desktop' },
            { resource: 'subdomains', access: 'write' },
        ]);

        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
        expect(results).toEqual(['/alice/Desktop', true]);
    });

    // Only the missing half is asked about.
    it('asks only for what is missing, and keeps held entries on a denial', async () => {
        routes({ held: { 'apps-of-user:u-1:read': true } });
        const mod = makeModule({ requestPermission: () => false });

        const results = await request.call(mod, [
            { resource: 'apps' },
            { resource: 'folder', name: 'Videos', access: 'write' },
        ]);

        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'fs:/alice/Videos:write',
        });
        expect(results).toEqual([true, undefined]);
    });

    // Another app's root dir can never be claimed, so asking must not cost the
    // user a consent prompt or leave a grant behind.
    it('does not prompt for an app root dir that is not the caller own', async () => {
        routes({ rootDir: [{ error: true, reason: 'app_mismatch' }] });
        const mod = makeModule({ requestPermission: () => true });

        expect(
            await request.call(mod, [{ resource: 'appRootDir', app: 'app-2' }]),
        ).toEqual([undefined]);
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    // A grant can lag the permission cache, so the first refusal after one
    // isn't final — in a batch exactly as in a single request.
    it('keeps asking for the app root dir after the pooled grant', async () => {
        routes({
            rootDir: [
                { error: true, code: 'forbidden' }, // refused before the grant
                { error: true }, // first ask after it: cache still stale
                { path: '/root' },
            ],
        });
        const mod = makeModule({ requestPermission: () => true });

        expect(
            await request.call(mod, [{ resource: 'appRootDir', app: 'app-1' }]),
        ).toEqual([{ path: '/root' }]);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'app-root-dir:app-1:read',
        });
        expect(callsTo(ROOT_DIR_ROUTE)).toHaveLength(3);
    });

    it('validates every entry before prompting for any of them', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await expect(
            request.call(mod, [
                { resource: 'apps' },
                { resource: 'folder', name: 'Trash' },
            ]),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    // One prompt is one decision, so a shared `create` value applies to it.
    it('applies a single `create` value shared across a batch', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await request.call(mod, [
            { resource: 'permission', permission: 'a:read', create: true },
            { resource: 'permission', permission: 'b:read' },
        ]);

        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permissions: ['a:read', 'b:read'],
            create: true,
        });
    });

    it('rejects conflicting `create` values across a batch, before any prompt', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await expect(
            request.call(mod, [
                { resource: 'permission', permission: 'a:read', create: true },
                {
                    resource: 'permission',
                    permission: 'b:read',
                    create: 'file',
                },
            ]),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    // `false` is a value, not an absence: it must reach the prompt, and it
    // conflicts with `true` the same way `'file'` does.
    it('carries a shared `create: false` across a batch and treats it as conflicting with `true`', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await request.call(mod, [
            { resource: 'permission', permission: 'a:read', create: false },
            { resource: 'permission', permission: 'b:read' },
        ]);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permissions: ['a:read', 'b:read'],
            create: false,
        });

        await expect(
            request.call(mod, [
                { resource: 'permission', permission: 'a:read', create: false },
                { resource: 'permission', permission: 'b:read', create: true },
            ]),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
    });

    // `create` only means something on `'permission'` entries; a stray one
    // elsewhere in the batch must not be read as a second, conflicting value.
    it('ignores a stray `create` on a non-permission entry in a batch', async () => {
        const mod = makeModule({ requestPermission: () => true });

        await request.call(mod, [
            { resource: 'permission', permission: 'a:read', create: true },
            { resource: 'apps', create: 'file' },
        ]);

        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permissions: ['a:read', 'apps-of-user:u-1:read'],
            create: true,
        });
    });

    it('rejects an entry with no resource, an unknown one, or a stray second argument', async () => {
        const mod = makeModule();
        await expect(
            request.call(mod, [{ name: 'Desktop' }]),
        ).rejects.toMatchObject({
            code: 'invalid_argument',
        });
        await expect(
            request.call(mod, [{ resource: 'folders', name: 'Desktop' }]),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
        await expect(
            request.call(mod, [{ resource: 'apps' }], { access: 'read' }),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
    });

    // An inherited `Object` member is not a resource here either.
    it('rejects a batch entry naming an Object member as its resource', async () => {
        await expect(
            request.call(makeModule(), [{ resource: 'toString' }]),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
    });

    it('answers a batch check per entry, in order', async () => {
        routes({
            held: {
                'fs:/alice/Desktop:read': true,
                'apps-of-user:u-1:write': false,
            },
        });
        const mod = makeModule();

        expect(
            await check.call(mod, [
                { resource: 'folder', name: 'Desktop' },
                { resource: 'apps', access: 'write' },
            ]),
        ).toEqual([true, false]);
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('resolves an empty batch to an empty list without asking anything', async () => {
        const mod = makeModule();
        expect(await request.call(mod, [])).toEqual([]);
        expect(await check.call(mod, [])).toEqual([]);
        expect(mockReq).not.toHaveBeenCalled();
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });
});

describe('perms check(resource, details)', () => {
    it('answers from the permission check without prompting', async () => {
        routes({ held: { 'fs:/alice/Documents:write': true } });
        const mod = makeModule();

        expect(
            await check.call(mod, 'folder', {
                name: 'Documents',
                access: 'write',
            }),
        ).toBe(true);
        expect(mockReq).toHaveBeenCalledWith(mod.puter, CHECK_ROUTE, {
            permissions: ['fs:/alice/Documents:write'],
        });
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('checks the new resources without prompting, in one batch', async () => {
        routes({
            held: {
                'fs:/alice/notes.txt:write': true,
                'events:background': false,
                [`manage:kv-share-read:u-1:${SELF_UID}:rooms`]: true,
            },
        });
        const mod = makeModule({ whoami: { ...WHOAMI, app_name: SELF_UID } });

        expect(
            await check.call(mod, [
                { resource: 'fs', path: '~/notes.txt', access: 'write', create: false },
                { resource: 'backgroundEvents' },
                { resource: 'kvShare', prefix: 'rooms:' },
            ]),
        ).toEqual([true, false, true]);
        expect(callsTo(CHECK_ROUTE)).toHaveLength(1);
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('checks the same permission strings the request asks for', async () => {
        const mod = makeModule();

        await check.call(mod, 'apps', { access: 'write' });
        expect(mockReq).toHaveBeenLastCalledWith(mod.puter, CHECK_ROUTE, {
            permissions: ['apps-of-user:u-1:write'],
        });

        await check.call(mod, 'subdomains');
        expect(mockReq).toHaveBeenLastCalledWith(mod.puter, CHECK_ROUTE, {
            permissions: ['subdomains-of-user:u-1:read'],
        });

        await check.call(mod, 'fs:/alice:read');
        expect(mockReq).toHaveBeenLastCalledWith(mod.puter, CHECK_ROUTE, {
            permissions: ['fs:/alice:read'],
        });

        await check.call(mod, 'kvShare', { prefix: 'rooms:', access: 'write' });
        expect(mockReq).toHaveBeenLastCalledWith(mod.puter, CHECK_ROUTE, {
            permissions: [`manage:kv-share-write:u-1:${SELF_UID}:rooms`],
        });
    });

    // Read access can come from an ACL grant no `fs:` string names, so the same
    // stat that settles a request settles the check too.
    it('accepts a folder it can stat as readable', async () => {
        const mod = makeModule({ stat: async () => ({ id: 1 }) });

        expect(await check.call(mod, 'folder', { name: 'Desktop' })).toBe(true);
        expect(callsTo(CHECK_ROUTE)).toHaveLength(0);
    });

    it('reports false when the permission is not held', async () => {
        routes({ held: { 'apps-of-user:u-1:read': false } });
        expect(await check.call(makeModule(), 'apps')).toBe(false);
    });

    // A half-granted set still needs the prompt, so it cannot read as held.
    it('reports false when only some of a set is held', async () => {
        routes({
            held: {
                'app-data:app-target:kv:read': true,
                'app-data:app-target:fs:read': false,
            },
        });
        expect(
            await check.call(makeModule(), 'appData', {
                app: 'contacts',
                scopes: 'read',
            }),
        ).toBe(false);
    });

    it('treats an app asking about its own data as already allowed', async () => {
        expect(
            await check.call(makeModule(), 'appData', {
                app: SELF_UID,
                scopes: 'read',
            }),
        ).toBe(true);
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('reads email access off whoami when the address is present', async () => {
        const mod = makeModule({
            whoami: { ...WHOAMI, email: 'alice@example.com' },
        });
        expect(await check.call(mod, 'email')).toBe(true);
        expect(mockReq).not.toHaveBeenCalled();
    });

    it('falls back to the permission check when no email is on whoami', async () => {
        routes({ held: { 'user:u-1:email:read': false } });
        expect(await check.call(makeModule(), 'email')).toBe(false);
    });

    // The read-only mode of the route: asking must not provision the directory.
    it('probes the server for app root dir access without provisioning it', async () => {
        routes({ rootDir: [{ allowed: true }] });
        const mod = makeModule();

        expect(
            await check.call(mod, 'appRootDir', { app: { uid: 'app-1' } }),
        ).toBe(true);
        expect(mockReq).toHaveBeenCalledWith(mod.puter, ROOT_DIR_ROUTE, {
            app_uid: 'app-1',
            access: 'read',
            check: true,
        });
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();

        // The queue is empty now, so the route refuses: not held.
        expect(await check.call(mod, 'appRootDir', { app: 'app-1' })).toBe(
            false,
        );
    });

    it('rejects an invalid `create` value the same way `request` does', async () => {
        const mod = makeModule();
        await expect(
            check.call(mod, 'permission', {
                permission: 'a:read',
                create: 'socket',
            }),
        ).rejects.toMatchObject({ code: 'invalid_argument' });
    });

    // A failed check is not a denial — reporting one would prompt needlessly.
    it('surfaces a failed check rather than reporting false', async () => {
        mockReq.mockResolvedValue({
            error: true,
            message: 'nope',
            code: 'unauthorized',
        });
        await expect(check.call(makeModule(), 'apps')).rejects.toMatchObject({
            message: 'nope',
            code: 'unauthorized',
        });
        await expect(
            check.call(makeModule(), 'appRootDir', { app: 'app-1' }),
        ).rejects.toMatchObject({ message: 'nope', code: 'unauthorized' });
    });
});

// A check that couldn't be made is not a refusal, and a request has the prompt
// to fall back on — the one it would have raised before there was a check.
describe('perms request(...) when the server cannot answer', () => {
    beforeEach(() => {
        mockReq.mockResolvedValue({
            error: true,
            message: 'nope',
            code: 'internal_error',
        });
    });

    it('falls through to the prompt, alone and in a batch', async () => {
        const mod = makeModule({ requestPermission: () => true });

        expect(await request.call(mod, 'apps')).toBe(true);
        expect(mod.puter.ui.requestPermission).toHaveBeenLastCalledWith({
            permission: 'apps-of-user:u-1:read',
        });
        expect(
            await request.call(mod, [
                { resource: 'apps' },
                { resource: 'subdomains' },
            ]),
        ).toEqual([true, true]);
    });

    it('falls through for an app root dir the server would not confirm', async () => {
        vi.useFakeTimers();
        try {
            const mod = makeModule({ requestPermission: () => true });

            const pending = request.call(mod, 'appRootDir', { app: 'app-1' });
            await vi.runAllTimersAsync();

            expect(await pending).toBeUndefined();
            expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
                permission: 'app-root-dir:app-1:read',
            });
        } finally {
            vi.useRealTimers();
        }
    });
});

// The behaviour change to the two methods that shipped and go through
// `request`: they now settle from what is held instead of always prompting.
describe('perms request(permission) on an already-held permission', () => {
    it('resolves true without prompting, alone and through requestPermission', async () => {
        routes({ held: { 'fs:/alice/x:read': true } });
        const mod = {
            ...makeModule(),
            requestPermission: (...args) => request.call(mod, ...args),
        };

        expect(await request.call(mod, 'fs:/alice/x:read')).toBe(true);
        expect(await mod.requestPermission('fs:/alice/x:read')).toBe(true);
        expect(mod.puter.ui.requestPermission).not.toHaveBeenCalled();
    });

    it('still prompts for one that is not held', async () => {
        const mod = {
            ...makeModule({ requestPermission: () => false }),
            requestPermission: (...args) => request.call(mod, ...args),
        };

        expect(await mod.requestPermission('fs:/alice/x:read')).toBe(false);
        expect(mod.puter.ui.requestPermission).toHaveBeenCalledWith({
            permission: 'fs:/alice/x:read',
        });
    });
});
