import { suite } from '../harness/types.ts';
import type { TestContext } from '../harness/types.ts';

const home = (t: TestContext) => `/${t.env.users.user.username}`;

/** A unique path under the acting user's home. */
const scratch = (t: TestContext, label: string) =>
    `${home(t)}/sharing-${label}-${Math.random().toString(36).slice(2, 8)}.txt`;

/** Read a file as the `other` user — plain fetch, so it works everywhere. */
const readAsOther = (t: TestContext, path: string) =>
    fetch(`${t.env.apiOrigin}/read?${new URLSearchParams({ file: path })}`, {
        headers: {
            Authorization: `Bearer ${t.env.users.other.token}`,
            Origin: t.env.apiOrigin,
        },
    });

export default suite('sharing', {
    'share gives another user access, unshare takes it back': async (t) => {
        const path = scratch(t, 'roundtrip');
        await t.puter.fs.write(path, 'shared content');

        const before = await readAsOther(t, path);
        t.assert.ok(
            before.status !== 200,
            `should not read before sharing (got ${before.status})`,
        );

        const shares = await t.puter.fs.share(
            path,
            t.env.users.other.username,
            'read',
        );
        t.assert.equal(shares.length, 1);
        t.assert.equal(shares[0].mode, 'read');
        t.assert.equal(shares[0].holder, t.env.users.other.username);
        // The path a recipient sees is masked, so the name is what labels it.
        t.assert.equal(shares[0].name, path.split('/').pop());

        const after = await readAsOther(t, path);
        t.assert.equal(after.status, 200);
        t.assert.equal(await after.text(), 'shared content');

        const revoked = await t.puter.fs.unshare(
            path,
            t.env.users.other.username,
        );
        t.assert.equal(revoked.revoked, 1);

        const afterRevoke = await readAsOther(t, path);
        t.assert.ok(
            afterRevoke.status !== 200,
            `read should fail after unshare (got ${afterRevoke.status})`,
        );
    },

    'a link without an account is read only and opens with its token': async (t) => {
        const path = scratch(t, 'public');
        await t.puter.fs.write(path, 'for the public');
        const recipient = { anyone: true, requireAccount: false };

        await t.assert.rejects(
            () => t.puter.fs.share(path, recipient, 'write'),
            'a no-account link cannot grant write',
        );

        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const [link] = await t.puter.fs.share({ path, recipient, expiresAt });
        t.assert.equal(link?.requireAccount, false);
        t.assert.equal(link?.expiresAt, expiresAt.toISOString());
        const [rotated] = await t.puter.fs.share({ path, recipient, rotate: true });
        t.assert.ok(rotated?.url !== link?.url, 'rotating gives a new address');
        t.assert.equal(rotated?.expiresAt, link?.expiresAt);
        const token = rotated!.url!.split('/s/')[1];

        const open = await fetch(`${t.env.apiOrigin}/share/public/${token}`, {
            headers: { Origin: t.env.apiOrigin },
        });
        t.assert.equal(open.status, 200);
        t.assert.equal((await open.json()).name, path.split('/').pop());

        await t.puter.fs.unshare(path, { anyone: true });
        const closed = await fetch(`${t.env.apiOrigin}/share/public/${token}`, {
            headers: { Origin: t.env.apiOrigin },
        });
        t.assert.equal(closed.status, 404);
    },

    'an app makes links where the user allowed it': async (t) => {
        const name = `sharing-links-${Math.random().toString(36).slice(2, 8)}`;
        const dir = `${home(t)}/${name}`;
        const path = `${dir}/photo.txt`;
        await t.puter.fs.mkdir(dir);
        await t.puter.fs.write(path, 'from an app');
        const app = await t.puter.apps.create(name, `https://example.com/${name}`);
        const appUid = (app as unknown as { uid: string }).uid;

        const asUser = async (route: string, body: Record<string, unknown>) => {
            const response = await fetch(`${t.env.apiOrigin}${route}`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${t.env.users.user.token}`,
                },
                body: JSON.stringify({ app_uid: appUid, ...body }),
            });
            t.assert.equal(response.status, 200);
            return response.json();
        };
        const { token } = (await asUser('/auth/get-user-app-token', {})) as {
            token: string;
        };
        await asUser('/auth/grant-user-app', { permission: `fs:${dir}:read` });

        // setAuthToken keeps the app identity, so it is put back afterwards.
        const sdk = t.puter as unknown as { appID?: string; appDataPath?: string };
        const { appID, appDataPath } = sdk;
        const recipient = { anyone: true } as const;
        const link = { path: dir, access: 'link' } as const;
        t.puter.setAuthToken(token);
        try {
            t.assert.equal(await t.puter.perms.check('fs', link), false);
            const refused = (await t.assert.rejects(() =>
                t.puter.fs.share(path, recipient, 'read'),
            )) as { code?: string };
            t.assert.equal(refused.code, 'link_permission_required');

            await asUser('/auth/grant-user-app', { permission: `fs:${dir}:link` });
            t.assert.equal(await t.puter.perms.request('fs', link), true);
            const [share] = await t.puter.fs.share(path, recipient, 'read');
            t.assert.equal(share.anyone, true);
            t.assert.equal((await readAsOther(t, path)).status, 200);
            const { revoked } = await t.puter.fs.unshare(path, recipient);
            t.assert.equal(revoked, 1);
        } finally {
            t.puter.setAuthToken(t.env.users.user.token);
            sdk.appID = appID;
            sdk.appDataPath = appDataPath;
        }
    },

    'anyone with the link opens an item to another signed-in account': async (t) => {
        const path = scratch(t, 'anyone');
        await t.puter.fs.write(path, 'for anyone');
        const before = await readAsOther(t, path);
        t.assert.ok(before.status !== 200, `should start closed (got ${before.status})`);

        // This env runs with plan gates off, so the paid-plan check is covered
        // server-side; what this exercises is the round trip through the API.
        const [share] = await t.puter.fs.share(path, { anyone: true }, 'read');
        t.assert.equal(share.anyone, true);
        t.assert.equal(share.holder, null);
        t.assert.equal(share.mode, 'read');

        const after = await readAsOther(t, path);
        t.assert.equal(after.status, 200);
        t.assert.equal(await after.text(), 'for anyone');

        const listed = await t.puter.fs.getShares(path);
        t.assert.equal(listed.length, 1);
        t.assert.equal(listed[0].anyone, true);

        const revoked = await t.puter.fs.unshare(path, { anyone: true });
        t.assert.equal(revoked.revoked, 1);
        const closed = await readAsOther(t, path);
        t.assert.ok(closed.status !== 200, `should close again (got ${closed.status})`);
    },

    'getShareLink builds the link that opens a file in an app': async (t) => {
        const path = scratch(t, 'link');
        const written = await t.puter.fs.write(path, 'open me');
        const guiOrigin = new URL(t.puter.defaultGUIOrigin).origin;

        const link = new URL(await t.puter.fs.getShareLink(path, 'editor'));
        t.assert.equal(link.origin, guiOrigin);
        t.assert.equal(link.pathname, '/app/editor');
        t.assert.equal(link.searchParams.get('file'), written.uid);

        // A uid stands in for the path, and so does the options form.
        t.assert.equal(await t.puter.fs.getShareLink(written.uid, 'editor'), link.href);
        t.assert.equal(
            await t.puter.fs.getShareLink({ uid: written.uid, appName: 'editor' }),
            link.href,
        );
    },

    'getShareLink refuses a directory and needs an app to open with': async (t) => {
        const dir = `${home(t)}/sharing-linkdir-${Math.random().toString(36).slice(2, 8)}`;
        await t.puter.fs.mkdir(dir);
        const notAFile = await t.assert.rejects(() => t.puter.fs.getShareLink(dir, 'editor'));
        t.assert.equal((notAFile as { code?: string }).code, 'not_a_file');

        const path = scratch(t, 'noapp');
        await t.puter.fs.write(path, 'x');
        // Outside a Puter app the SDK has no app of its own to fall back on.
        const noApp = await t.assert.rejects(() => t.puter.fs.getShareLink(path));
        t.assert.equal((noApp as { code?: string }).code, 'app_name_required');
    },

    'share accepts an options object and defaults to read': async (t) => {
        const path = scratch(t, 'options');
        await t.puter.fs.write(path, 'x');

        const shares = await t.puter.fs.share({
            path,
            recipient: { username: t.env.users.other.username },
        });
        t.assert.equal(shares[0].mode, 'read');
        t.assert.equal(shares[0].path, path);
    },

    'share says whether it created access or the recipient already had it': async (t) => {
        const path = scratch(t, 'isnew');
        await t.puter.fs.write(path, 'x');

        const first = await t.puter.fs.share(path, t.env.users.other.username, 'read');
        t.assert.equal(first[0].isNew, true);

        const again = await t.puter.fs.share(path, t.env.users.other.username, 'read');
        t.assert.equal(again[0].isNew, false);

        // A listing describes standing access, so it does not carry it.
        const listed = await t.puter.fs.getShares(path);
        t.assert.equal(listed[0].isNew, undefined);
    },

    'getShares reports who can reach an item': async (t) => {
        const path = scratch(t, 'getshares');
        await t.puter.fs.write(path, 'x');
        await t.puter.fs.share(path, t.env.users.other.username, 'write');

        const shares = await t.puter.fs.getShares(path);
        t.assert.equal(shares.length, 1);
        t.assert.equal(shares[0].holder, t.env.users.other.username);
        t.assert.equal(shares[0].mode, 'write');
        t.assert.equal(shares[0].issuer, t.env.users.user.username);
    },

    'stat and readdir report whether an item is shared': async (t) => {
        // A directory of its own, so the listing is just these two entries.
        const dir = scratch(t, 'flag').replace(/\.txt$/, '');
        const shared = `${dir}/shared.txt`;
        const sibling = `${dir}/sibling.txt`;
        await t.puter.fs.write(shared, 'x', { createMissingParents: true });
        await t.puter.fs.write(sibling, 'x');
        await t.puter.fs.share(shared, t.env.users.other.username, 'write');

        const listing = await t.puter.fs.readdir(dir);
        const flags = Object.fromEntries(
            listing.map((item) => [item.name, item.is_shared]),
        );
        t.assert.equal(flags['shared.txt'], true);
        t.assert.equal(flags['sibling.txt'], false);

        const item = await t.puter.fs.stat(shared, { returnShares: true });
        t.assert.equal(item.is_shared, true);
        t.assert.equal(item.shares.length, 1);
        t.assert.equal(item.shares[0].holder, t.env.users.other.username);
        t.assert.equal(item.shares[0].mode, 'write');
        // Mapped into the same shape `getShares()` publishes.
        t.assert.equal(item.shares[0].entryUid, item.uid);
        t.assert.equal(item.shares[0].inheritedFrom, null);

        await t.puter.fs.unshare(shared, t.env.users.other.username);
        const after = await t.puter.fs.stat(shared);
        t.assert.equal(after.is_shared, false);
        t.assert.equal(after.shares, undefined);
    },

    'changing the mode replaces the share rather than adding one': async (t) => {
        const path = scratch(t, 'remode');
        await t.puter.fs.write(path, 'x');

        await t.puter.fs.share(path, t.env.users.other.username, 'read');
        await t.puter.fs.share(path, t.env.users.other.username, 'write');

        const shares = await t.puter.fs.getShares(path);
        t.assert.equal(shares.length, 1);
        t.assert.equal(shares[0].mode, 'write');
    },

    'listShared returns a page envelope with a total': async (t) => {
        const path = scratch(t, 'listed');
        await t.puter.fs.write(path, 'x');
        await t.puter.fs.share(path, t.env.users.other.username, 'read');

        const page = await t.puter.fs.listShared({ includeTotal: true });
        t.assert.ok(Array.isArray(page.items), 'items should be an array');
        t.assert.equal(typeof page.total, 'number');
        // The sharer is not the holder, so their own item is not listed here.
        t.assert.ok(
            !page.items.some((share) => share.path === path),
            'sharer should not see their own item in shared-with-me',
        );
    },

    'listSharedByMe lists what you shared out, invites included': async (t) => {
        const path = scratch(t, 'outbound');
        await t.puter.fs.write(path, 'x');
        await t.puter.fs.share(path, t.env.users.other.username, 'read');
        const email = `pending-${Math.random().toString(36).slice(2, 8)}@test.local`;
        await t.puter.fs.share(path, email);

        const page = await t.puter.fs.listSharedByMe({ includeTotal: true });
        t.assert.ok(Array.isArray(page.items), 'items should be an array');
        t.assert.equal(typeof page.total, 'number');

        // Own items appear at their real path, with the holder named.
        const mine = page.items.filter((share) => share.path === path);
        t.assert.ok(
            mine.some((share) => share.holder === t.env.users.other.username),
            'the claimed share should be listed',
        );
        const invite = mine.find((share) => share.pending);
        t.assert.ok(invite, 'the unclaimed invite should be listed');
        t.assert.equal(invite!.recipientEmail, email);
        t.assert.equal(invite!.holder, null);
    },

    'listSharedByMe pages through the cursor': async (t) => {
        const paths = [scratch(t, 'page-a'), scratch(t, 'page-b')];
        for (const path of paths) {
            await t.puter.fs.write(path, 'x');
            await t.puter.fs.share(path, t.env.users.other.username, 'read');
        }

        const seen: string[] = [];
        let cursor: string | undefined;
        // Bounded: the account accumulates shares across the suite, but far
        // fewer than this many pages.
        for (let page = 0; page < 100; page++) {
            const listed = await t.puter.fs.listSharedByMe({ limit: 1, cursor });
            t.assert.ok(listed.items.length <= 1, 'limit should bound the page');
            seen.push(...listed.items.map((share) => share.path));
            cursor = listed.cursor;
            if (!cursor) break;
        }

        t.assert.equal(cursor, undefined);
        for (const path of paths) {
            t.assert.ok(seen.includes(path), `${path} should be paged through`);
        }
    },

    'sharing an unknown recipient rejects': async (t) => {
        const path = scratch(t, 'nobody');
        await t.puter.fs.write(path, 'x');

        let failed = false;
        try {
            await t.puter.fs.share(path, 'no-such-user-zzz', 'read');
        } catch (e) {
            failed = true;
            t.assert.ok(
                typeof (e as { code?: string }).code === 'string',
                'error should carry a code',
            );
        }
        t.assert.ok(failed, 'sharing with an unknown user should reject');
    },

    'a recipient gets a masked path that still resolves': async (t) => {
        const path = scratch(t, 'masked');
        await t.puter.fs.write(path, 'masked content');
        await t.puter.fs.share(path, t.env.users.other.username, 'read');

        const page = await fetch(
            `${t.env.apiOrigin}/share/shared-with-me?limit=200`,
            {
                headers: {
                    Authorization: `Bearer ${t.env.users.other.token}`,
                    Origin: t.env.apiOrigin,
                },
            },
        ).then((r) => r.json() as Promise<{ items: Record<string, string>[] }>);

        const listed = page.items.find((item) => item.uid_entry);
        const shared = page.items.find(
            (item) => item.name === path.split('/').pop(),
        );
        t.assert.ok(listed && shared, 'the share should be listed');

        // The exact masked shape: owner, entry uid, leaf name — and nothing
        // of the owner's tree between them. The backend still resolves it.
        t.assert.equal(
            shared!.path,
            `${home(t)}/${shared!.uid_entry}/${shared!.name}`,
        );

        const read = await fetch(
            `${t.env.apiOrigin}/read?${new URLSearchParams({ file: shared!.path })}`,
            {
                headers: {
                    Authorization: `Bearer ${t.env.users.other.token}`,
                    Origin: t.env.apiOrigin,
                },
            },
        );
        t.assert.equal(read.status, 200);
        t.assert.equal(await read.text(), 'masked content');
    },

    'listShared carries what a file browser needs to render an item': async (
        t,
    ) => {
        const path = scratch(t, 'render');
        await t.puter.fs.write(path, 'x');
        await t.puter.fs.share(path, t.env.users.other.username, 'read');

        const page = await fetch(
            `${t.env.apiOrigin}/share/shared-with-me?limit=200`,
            {
                headers: {
                    Authorization: `Bearer ${t.env.users.other.token}`,
                    Origin: t.env.apiOrigin,
                },
            },
        ).then((r) => r.json() as Promise<{ items: Record<string, unknown>[] }>);

        const shared = page.items.find(
            (item) => item.name === path.split('/').pop(),
        );
        t.assert.ok(shared, 'the share should be listed');
        t.assert.equal(shared!.owner, t.env.users.user.username);
        t.assert.equal(typeof shared!.type, 'string');
    },

    'unsharing something never shared reports nothing revoked': async (t) => {
        const path = scratch(t, 'noop');
        await t.puter.fs.write(path, 'x');

        const result = await t.puter.fs.unshare(
            path,
            t.env.users.other.username,
        );
        t.assert.equal(result.revoked, 0);
    },

    'unshare lists a refused pair and still withdraws the others': async (t) => {
        const path = scratch(t, 'partial');
        await t.puter.fs.write(path, 'x');
        await t.puter.fs.share(path, t.env.users.other.username, 'read');

        // The owner can't be removed from their own item. The item is named
        // from the home directory, and comes back as its absolute path.
        const result = await t.puter.fs.unshare({
            path: path.replace(home(t), '~'),
            recipients: [t.env.users.other.username, t.env.users.user.username],
        });
        t.assert.equal(result.revoked, 1);
        t.assert.equal(result.failed.length, 1);
        t.assert.equal(result.failed[0].recipient, t.env.users.user.username);
        t.assert.equal(result.failed[0].path, path);
        t.assert.equal(result.failed[0].code, 'cannot_revoke_owner');
        t.assert.equal(typeof result.failed[0].message, 'string');

        const after = await readAsOther(t, path);
        t.assert.ok(after.status !== 200, `read should fail after unshare (got ${after.status})`);
    },

    'unshare rejects when every pair was refused': async (t) => {
        const path = scratch(t, 'refused');
        const written = await t.puter.fs.write(path, 'x');

        const error = (await t.assert.rejects(() =>
            t.puter.fs.unshare(path, t.env.users.user.username),
        )) as { message?: string; code?: string; failed?: Record<string, string>[] };
        t.assert.equal(error.code, 'cannot_revoke_owner');
        t.assert.equal(typeof error.message, 'string');
        t.assert.equal(error.failed?.length, 1);
        t.assert.equal(error.failed?.[0].path, path);
        t.assert.equal(error.failed?.[0].code, 'cannot_revoke_owner');

        // Named by UID, the pair carries the UID and no path.
        const byUid = (await t.assert.rejects(() =>
            t.puter.fs.unshare({ uid: written.uid, recipient: t.env.users.user.username }),
        )) as { code?: string; failed?: Record<string, string>[] };
        t.assert.equal(byUid.code, 'cannot_revoke_owner');
        t.assert.equal(byUid.failed?.[0].uid, written.uid);
        t.assert.equal(byUid.failed?.[0].path, undefined);
    },

    'unshare resolves when the recipient or the item is gone': async (t) => {
        const path = scratch(t, 'gone');
        await t.puter.fs.write(path, 'x');

        const noUser = await t.puter.fs.unshare(path, 'no-such-user-zzz');
        t.assert.equal(noUser.revoked, 0);
        t.assert.equal(noUser.failed.length, 1);
        t.assert.equal(noUser.failed[0].recipient, 'no-such-user-zzz');
        t.assert.equal(noUser.failed[0].code, 'user_does_not_exist');

        // A relative name comes back as the absolute path it resolved to.
        const name = scratch(t, 'missing').split('/').pop()!;
        const noItem = await t.puter.fs.unshare(name, t.env.users.other.username);
        t.assert.equal(noItem.revoked, 0);
        t.assert.equal(noItem.failed.length, 1);
        t.assert.equal(noItem.failed[0].code, 'subject_does_not_exist');
        t.assert.ok(
            noItem.failed[0].path?.startsWith(`${home(t)}/`) &&
                noItem.failed[0].path.endsWith(`/${name}`),
            `path should be absolute (got ${noItem.failed[0].path})`,
        );
    },

    'sharing with an unregistered address records an invite': async (t) => {
        const path = scratch(t, 'invite');
        await t.puter.fs.write(path, 'x');
        const email = `nobody-${Math.random().toString(36).slice(2, 8)}@test.local`;

        // An address with no account is invited rather than refused: the
        // share waits for whoever proves they own it.
        const created = await t.puter.fs.share(path, email);
        t.assert.equal(created.length, 1);
        t.assert.equal(created[0].pending, true);
        t.assert.equal(created[0].recipientEmail, email);

        // It shows on the item so the sharer can see who was asked.
        const shares = await t.puter.fs.getShares(path);
        const invite = shares.find((share) => share.pending);
        t.assert.ok(invite, 'the invite should be listed');
        t.assert.equal(invite!.recipientEmail, email);

        // And can be taken back before it is claimed.
        const result = await t.puter.fs.unshare(path, email);
        t.assert.equal(result.revoked, 1);
        const after = await t.puter.fs.getShares(path);
        t.assert.equal(
            after.filter((share) => share.pending).length,
            0,
        );
    },
});
