---
title: puter.fs.share()
description: Give another Puter user access to a file or directory in your own storage.
platforms: [websites, apps, nodejs, workers]
---

This method gives another Puter user access to a file or directory you own, or one you have been given `manage` access to.

> **What an app can share.** An app never gets more reach than it was given. It
> can share its own AppData, and files the user specifically granted it, at up
> to the level of access it holds itself — so an app with read access can grant
> read, and nothing more. Files its user owns but never handed to the app stay
> out of reach, and `listShared()` shows an app only the shares it can reach.
> Shares an app creates are attributed to the user and carry `issuedByApp`, so
> the owner can tell them apart in [`getShares()`](/FS/getShares/) — and those
> are the only ones an app can list or withdraw on an item. Opening an item to
> anyone with the link is the owner's own call, never an app's.

## Syntax

```js
puter.fs.share(path, recipient)
puter.fs.share(path, recipient, mode)
puter.fs.share(path, recipient, mode, options)
puter.fs.share(options)
```

## Parameters

#### `path` (String) (required)

The path to the file or directory to share.
If `path` is not absolute, it will be resolved relative to the app's root directory.

#### `recipient` (String | Object | Array) (required)

Who to share with. A string containing `@` is treated as an email address, and any other string as a username. You can also pass `{ email }` or `{ username }`, or an array to share with several people at once.

Where the deployment has [Teams](/Teams/), pass `{ team: uid }` to share with every member of a team the caller belongs to — including anyone added to it later. There is no string form for a team: a bare string is always read as an email or username.

A team share is never refused for one member's sake, so it does not produce `recipient_not_accepting_shares`, and **recipient blocks do not apply to it**: the grant is the team's, not one colleague's to withhold from another. A member who has blocked you still reaches anything you share with a team you both belong to — they are simply not notified about it. Leaving the team is what ends that access.

Pass `{ anyone: true }` to share with **anyone with the link** — see below. Only the object form is read as that; the word `anyone` typed as a string is a username like any other.

#### `mode` (String) (optional)

How much access to grant. Defaults to `'read'`.

- `'read'` - Read the item.
- `'write'` - Read and change the item, and read the [earlier versions](/FS/listVersions/) of a file. Does **not** allow re-sharing it, or publishing a directory as a website.
- `'manage'` - Everything `'write'` allows, plus re-sharing the item with other people and publishing a shared directory as a website.
- `'list'`, `'see'` - Weaker than `read`; useful for making an item discoverable without exposing its contents.
- `'upload'` - Only for a [link that takes files](#links-that-take-files). People add files to a directory and see nothing in it.

#### `options` (Object) (optional)

An object with the following properties:

| Option | Type | Description |
|--------|------|-------------|
| `path` | `String` | Item to share. Required when passing options as the only argument. |
| `recipient` | `String \| Object \| Array` | Who to share with. |
| `mode` | `String` | Access to grant. Defaults to `'read'`. |
| `paths` | `Array` | Several items to share in one call. |
| `uid` | `String` | Item to share, by UID. Can be used instead of `path`. |
| `expiresAt` | `Date \| String \| Number` | When a [link without an account](#links-that-work-without-an-account) stops working, as a `Date`, ISO 8601 string or epoch milliseconds. It has to be in the future and at most 366 days ahead. Leave it out to keep the link's expiry, or pass `null` to remove it. A [link that takes files](#links-that-take-files) always has one, at most 90 days ahead. |
| `rotate` | `Boolean` | Give a [link without an account](#links-that-work-without-an-account) a new `url` and end the old one. |
| `title` | `String` | What a [link that takes files](#links-that-take-files) shows as its title, up to 100 characters. |
| `maxFileSize` | `Number` | The largest file a link that takes files accepts, in bytes. |
| `maxFiles` | `Number` | How many files a link that takes files accepts. |
| `maxTotalSize` | `Number` | How much a link that takes files accepts in all, in bytes. |

## Return value

A `Promise` that resolves to an array of share objects, one per recipient/item pair that succeeded. Each has:

- `uid` (String) - Identifier for this share.
- `mode` (String) - Access the recipient now has.
- `path` (String) - Path of the shared item, masked when you do not own it (see [`listShared()`](/FS/listShared/)).
- `name` (String) - Name of the shared item. The masked path hides the folder it sits in, so this is what to label it with.
- `entryUid` (String) - UID of the shared item.
- `isDir` (Boolean) - Whether the shared item is a directory.
- `issuer` (String) - Username of whoever granted the share.
- `holder` (String) - Username of whoever received it. `null` for a team share and for a link share.
- `anyone` (Boolean) - Present and `true` on the item's "anyone with the link" share. See below.
- `requireAccount` (Boolean) - `false` on a link without an account. Left out on other shares.
- `expiresAt` (String) - On a link without an account, when it stops working, as an ISO 8601 date. `null` if it never does.
- `url` (String) - On a link without an account, the address to hand out. Only the item's owner gets it.
- `title`, `maxFileSize`, `maxFiles`, `maxTotalSize` - On a [link that takes files](#links-that-take-files), what it is set to.
- `received` (Object) - On a link that takes files, how much arrived through it, as `{ files, bytes }`.
- `pausedBecause` (String) - On a link that takes files, present while it [takes nothing](#links-that-take-files). It is `'publishedSite'`, `'publicFolder'` or `'sharedWithAnyone'`.
- `inheritedFrom` (String) - Path of the shared ancestor this access comes from, or `null` when the share is on the item itself.
- `pending` (Boolean) - Present and `true` when the recipient's email has no confirmed Puter account. See below.
- `recipientEmail` (String) - Address a pending share was sent to. Only set when `pending`.
- `modified` (Number) - Last-modified time of the item, in unix seconds.
- `size` (Number) - Size of the item in bytes; `null` for a directory.
- `isNew` (Boolean) - Whether this call created access that did not exist before. `false` means the recipient already had it, possibly at a different mode — sharing again is not an error, so this is how you tell the two apart. Only `share()` reports it; a listing leaves it undefined.

Sharing the same item with the same person again **replaces** their access rather than adding a second share, so raising someone from `read` to `write` is just another call.

If some recipients succeed and others fail, the promise resolves with the ones that worked. It rejects only when every pair failed.

## Errors

A rejection carries `{ message, code }`. Because each recipient/item pair succeeds or fails on its own, these are the codes of the *pairs* that failed — you only see one as a rejection when every pair failed.

One refusal applies to the whole call instead: handing out access requires a verified phone number or a verified card on the account, on deployments that can verify either. An account on a paid plan is never asked — its card is already on file. An account a team created passes if the team's owner is verified, and is otherwise refused with `team_owner_unverified`. The rejection is `phone_verification_required` (or `card_verification_required` where only a card can be verified) and carries `factors`, the verifications the deployment accepts, in the order to offer them. Inside the Puter desktop the user is walked through it and the call is retried on its own. Withdrawing and listing shares never ask for this.

| `code` | Meaning |
| --- | --- |
| `subject_does_not_exist` | No such item, or you cannot see it. Also what a caller without permission to share gets, so the response never reveals which. |
| `forbidden` | You can see the item but may not share it at the level you asked for — or you asked to open it to anyone with the link, which only its owner may do (or undo), in person rather than through an app. An app also gets it when it asks for a new level on a share it didn't create. |
| `user_does_not_exist` | The username has no account. (An unknown *email* is invited instead — see below.) |
| `recipient_not_accepting_shares` | The recipient is not accepting this share — they have blocked you, or turned off new shares from everyone. Nothing is granted and they are not notified. Which of the two it is is not reported. |
| `email_not_allowed` | The address can't receive an invite — malformed, or refused by the deployment's policy. |
| `cannot_share_with_self` | You are the recipient. |
| `cannot_share_with_owner` | The recipient already owns the item. |
| `invalid_mode` | `mode` is not one of `see`, `list`, `read`, `write`, `manage` — or, for anyone with the link, not `read` or `write`. A link without an account takes `read` or `upload`, and `upload` works for no other recipient. |
| `subscription_required` | Sharing with anyone with the link is part of the paid plans, and the caller's account is on a free one. |
| `bad_request` | `expiresAt` isn't a future date within 366 days, `expiresAt` or `rotate` was passed without `requireAccount: false`, or one call asked for both kinds of link. Also an option of a link that takes files that is out of range or was passed without `mode: 'upload'`. |
| `not_enabled` | Links without an account, or links that take files, are off for the item's owner. No link is made. |
| `cannot_share_item` | Shortcuts, symbolic links and items in Trash can't have a link without an account. A link that takes files also needs a directory, and not a home directory or one in `AppData`. |
| `folder_is_public` | People you didn't name can see this directory, so no link can take files for it. |
| `too_many_upload_links` | You have as many links that take files as one account may have at a time (see [rate limits](/rate-limits-and-quotas/)). |
| `share_daily_limit_reached` | You have handed out as many new shares as one account may per day (see [rate limits](/rate-limits-and-quotas/)). |
| `too_many_recipients`, `too_many_items` | One call's fan-out cap; split the request. |

## Sharing with anyone with the link

`{ anyone: true }` opens the item to **every signed-in Puter account** that can name it — by the link the desktop offers, by one built with [`getShareLink()`](/FS/getShareLink/), or by its path. It takes `read` or `write`, never `manage`: a link hands out access, not the authority to share onward. An item inside a folder opened this way is reachable the same way.

```js
// Anyone signed in who has the link can read it.
const [share] = await puter.fs.share('report.txt', { anyone: true }, 'read');
share.anyone;   // true
share.holder;   // null — there is no one person

// Close it again.
await puter.fs.unshare('report.txt', { anyone: true });
```

Three things set it apart from sharing with a person:

- **It is the owner's call, in person.** Someone holding `manage` on the item can share it with people, but not open it to everyone; they get `forbidden`. So does an app acting for the owner, at any level of reach it was given: it can hand the item to a named recipient, but opening it to every account is not access to pass on. Closing the link is bounded the same way.
- **It is a paid-plan feature.** A free account is refused with `subscription_required`. The plan is checked again every time the link is used, so while the owner has no plan the link is silent — nobody has to find it and take it back — and it is not listed as a share by [`getShares()`](/FS/getShares/) or [`listSharedByMe()`](/FS/listSharedByMe/) either, since nobody can use it. The share itself is kept: once the owner is on a plan again the link works, and is listed, exactly as it was.
- **Nobody is told.** No notification goes out, and the item does not appear in anyone's [`listShared()`](/FS/listShared/); whoever has the link opens it from the link.

The share shows in [`getShares()`](/FS/getShares/) with `anyone: true` and a `null` `holder`. Sharing again with a different mode replaces it, as it does for a person.

## Links that work without an account

Pass `{ anyone: true, requireAccount: false }` to get a link that opens without signing in. These links are on for some accounts only.

```js
const [link] = await puter.fs.share({
    path: 'report.txt',
    recipient: { anyone: true, requireAccount: false },
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
});
puter.print(link.url);

// Stop the link.
await puter.fs.unshare('report.txt', { anyone: true });
```

- The link is read only. Asking for `write` rejects with `invalid_mode`.
- Sharing again keeps the same `url`. Pass `rotate: true` to get a new one.
- After a link expires or is stopped, sharing again makes a new `url`.
- As with other links, only the owner can create it, in person rather than through an app, and it needs a paid plan. It stops opening while the plan has lapsed or the owner's team doesn't allow public links.
- A link that has expired, was stopped or can't be opened for any other reason shows visitors a page saying it doesn't work.
- An item has one link that opens it, of one kind. Sharing it with the other kind replaces the first.
- A link without an account only works through its `url`. It does not give signed-in accounts access by path.
- Anyone who has the `url` can open it. Downloaded files still contain whatever metadata is inside them.
- A link to a folder covers what is inside it, except shortcuts, Trash and app data.
- Downloads and previews through the link count towards the owner's usage.

## Links that take files

Pass `mode: 'upload'` with `requireAccount: false` to get a link through which anyone can add files to a directory. They don't sign in, and they see nothing that is in it.

```js
const [link] = await puter.fs.share({
    path: 'Photos',
    recipient: { anyone: true, requireAccount: false },
    mode: 'upload',
    title: 'Photos from Saturday',
    maxFiles: 500,
});
puter.print(link.url);

// Stop taking files. A link that opens the directory stays.
await puter.fs.unshare({
    path: 'Photos',
    recipient: { anyone: true },
    mode: 'upload',
});
```

| Option | Default | Most |
|--------|---------|------|
| `expiresAt` | 14 days ahead | 90 days ahead |
| `maxFileSize` | 1 GiB | 5 GiB |
| `maxFiles` | 100 | 10,000 |
| `maxTotalSize` | 10 GiB | 100 GiB |

- **The page shows your username** next to the title, so people know who they send files to. It can't be hidden. The directory's name is not shown.
- Received files belong to you, and count against your storage. You pay for storing a file once it has arrived, and nothing for visits or files that were never finished.
- A received file never replaces one that is there. If its name is taken it gets a number, such as `photo (1).jpg`. Characters that hide or disguise a name are removed, and a name that ends in `.app` or `.weblink` gets `.txt` behind it, because opening such a file starts an app or opens an address.
- HTML, SVG and XML files are stored as plain downloads, so they don't open as a page. Files aren't scanned for malware.
- It isn't known who sent a file.
- A directory has one such link, next to the one that opens it. Sharing again changes the options you pass and keeps the rest, along with the `url` and what it has `received`. A link that has expired starts over with a new `url`.
- When a link is full, or you are out of storage, people are told that it can't take more files.
- The owner has to be in person, on a paid plan and allowed by their team, as for any link without an account.

People you didn't name can't see what strangers send you. No link that takes files can be made for a directory that is, or is inside, a [published website](/Hosting/), your `Public` directory, or a directory shared with `{ anyone: true }`. If a directory becomes one of these later, its link takes nothing until that ends, and [`getShares()`](/FS/getShares/) shows why in `pausedBecause`. To collect files and also show them, use two directories.

## Sharing with someone who has no account

A **well-formed** email address with no confirmed Puter account is **invited** rather than refused. The share is recorded and the recipient is emailed, but it grants nothing yet — the returned share carries `pending: true` and a `null` `holder`. An address that could never receive that invite is rejected with `email_not_allowed` instead of becoming an invite nobody can claim.

Access is written when they create an account with that address **and confirm it**. Signing up alone is not enough: until the address is confirmed it is a claim rather than an identity, and honouring it would hand the share to whoever registered it first.

An invite shows up in [`getShares()`](/FS/getShares/) with `pending: true`, and [`unshare()`](/FS/unshare/) cancels it.

```js
const [share] = await puter.fs.share('report.txt', 'newcomer@example.com');

if ( share.pending ) {
    puter.print(`Invited ${share.recipientEmail} — access starts when they join`);
} else {
    puter.print(`Shared with ${share.holder}`);
}
```

## Live updates

Changes inside a shared item are not pushed to recipients in real time —
filesystem socket events go to the item's owner only. A client that shows
shared content and needs it current should re-read it (`readdir`/`stat`)
when freshness matters, for example on focus or an explicit refresh.

## What sharing does not promise

A few things are worth knowing before you share something sensitive.

**A signed URL outlives the share.** Anyone who can read a shared item can
mint a signed URL for it, and that URL is a bearer token: it works for whoever
holds it, signed in or not. Signatures over an item you do not own expire after
an hour, but withdrawing access does not invalidate one that has already been
issued. Treat an hour as the floor on how long a recipient can keep, or pass
on, what you gave them.

**An app you have authorized can share on your behalf.** Sharing is done in
your name, so an app acting for you can share the items it can already reach —
its own AppData, and whatever you handed it — with anyone, and at any level it
holds itself. It cannot reach past that into the rest of your files. Shares an
app issued are marked with `issuedByApp` in
[`getShares()`](/FS/getShares/), so you can tell them apart from your own — and
they bound what it can undo: the shares you made yourself, the ones another app
made, and the ones a `manage` delegate made are not an app's to list, change or
take back, and none of them is an app's to open to anyone with the link. An
invite an app sent that nobody has claimed yet is dropped when you remove the
app, when the app can no longer reach the item, or when the item has come to
hold the AppData of another app that
[keeps its data private](/Perms/appData/#keeping-your-own-data-private). A
share an app made of your home or AppData folder is withdrawn when such an app
is first set up there; one you made yourself stands.

**A link is a bearer credential, with a sign-in.** An item open to anyone with
the link is open to any account that can name it, including a temporary one
created on the spot to look at it. Closing the share is the only way to close
the door; the link itself cannot be rotated. A [link without an account](#links-that-work-without-an-account) needs no sign-in at all.

**Moving an item into someone else's folder hands it over.** The folder's owner
becomes the item's owner, its bytes start counting against their storage rather
than yours, and any shares you had on it are withdrawn — they were yours to
give, and it is no longer yours. The same applies in reverse: files a recipient
creates inside a folder you shared belong to you and count against your
storage.

**Deleting a shared item withdraws its shares.** Deleting moves the item to
Trash, and every share on it and on everything inside it — people, teams, links
and unclaimed invites alike — is withdrawn at that moment. Restoring it from
Trash does not bring them back; share it again.

## Related

- [`puter.fs.unshare()`](/FS/unshare/) - Withdraw access
- [`puter.fs.getShares()`](/FS/getShares/) - See who can reach an item
- [`puter.fs.listShared()`](/FS/listShared/) - See what others have shared with you

## Examples

### Share a file with another user

```html;fs-share
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            // (1) create a file
            await puter.fs.write('report.txt', 'Quarterly numbers');

            // (2) share it, read-only
            const shares = await puter.fs.share('report.txt', 'friend@example.com');
            puter.print(`Shared with ${shares[0].holder} as ${shares[0].mode}<br>`);
        })()
    </script>
</body>
</html>
```

### Let someone edit, and let someone else re-share

```js
// An editor can change the file but cannot pass it on.
await puter.fs.share('report.txt', 'editor@example.com', 'write');

// A manager can edit it AND share it with other people.
await puter.fs.share('report.txt', 'manager@example.com', 'manage');
```

### Share one item with several people

```js
await puter.fs.share({
    path: 'report.txt',
    recipient: ['a@example.com', 'b@example.com'],
    mode: 'read',
});
```
